// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SELECTED_CHIP_ATTR,
  SELECTION_HIGHLIGHT_NAME,
  TEXT_BOX_ATTR,
  boxListText,
  highlightMayNotPaint,
  isWebKitEngine,
  canHighlightSelection,
  clearPendingSelection,
  isOnPendingSelection,
  pendingSelectionRanges,
  setPendingSelection,
} from './selection-mark';

/** A stand-in for CSS.highlights, which jsdom lacks. */
function stubHighlights() {
  const entries = new Map<string, Range[]>();
  class FakeHighlight {
    ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  }
  vi.stubGlobal('Highlight', FakeHighlight);
  vi.stubGlobal('CSS', {
    highlights: {
      set: (name: string, h: FakeHighlight) => entries.set(name, h.ranges),
      delete: (name: string) => entries.delete(name),
    },
  });
  return entries;
}

function rangeOver(node: Text, start: number, end: number): Range {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
}

/** jsdom has no layout: give a range one line box. */
function withRect(
  range: Range,
  rect: { left: number; top: number; width: number; height: number },
) {
  const box = {
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
  };
  (range as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [box];
  return range;
}

describe('the pending selection registry', () => {
  let owner: HTMLElement;
  let text: Text;

  beforeEach(() => {
    owner = document.createElement('div');
    const p = document.createElement('p');
    text = document.createTextNode('the quick brown fox');
    p.appendChild(text);
    owner.appendChild(p);
    document.body.appendChild(owner);
  });

  afterEach(() => {
    clearPendingSelection(owner);
    owner.remove();
    vi.unstubAllGlobals();
  });

  it('cannot highlight without the Custom Highlight API', () => {
    expect(canHighlightSelection()).toBe(false);
  });

  it('publishes the ranges under its highlight name and deletes them when cleared', () => {
    const entries = stubHighlights();
    expect(canHighlightSelection()).toBe(true);
    const range = rangeOver(text, 4, 9);

    setPendingSelection(owner, [range]);
    expect(entries.get(SELECTION_HIGHLIGHT_NAME)).toEqual([range]);
    expect(pendingSelectionRanges(document.body)).toEqual([range]);

    clearPendingSelection(owner);
    expect(entries.has(SELECTION_HIGHLIGHT_NAME)).toBe(false);
    expect(pendingSelectionRanges(document.body)).toEqual([]);
  });

  it('keeps each viewer apart: clearing one leaves the other painted', () => {
    const entries = stubHighlights();
    const other = document.createElement('div');
    other.appendChild(document.createTextNode('jumps over'));
    document.body.appendChild(other);
    const mine = rangeOver(text, 0, 3);
    const theirs = rangeOver(other.firstChild as Text, 0, 5);

    setPendingSelection(owner, [mine]);
    setPendingSelection(other, [theirs]);
    expect(entries.get(SELECTION_HIGHLIGHT_NAME)).toEqual([mine, theirs]);
    expect(pendingSelectionRanges(owner)).toEqual([mine]);

    clearPendingSelection(owner);
    expect(entries.get(SELECTION_HIGHLIGHT_NAME)).toEqual([theirs]);
    clearPendingSelection(other);
    other.remove();
  });

  it('counts a press inside a painted line box as on the selection', () => {
    stubHighlights();
    setPendingSelection(owner, [
      withRect(rangeOver(text, 4, 9), { left: 100, top: 50, width: 60, height: 20 }),
    ]);
    const p = owner.firstElementChild!;
    expect(isOnPendingSelection({ target: p, clientX: 130, clientY: 60 })).toBe(true);
    expect(isOnPendingSelection({ target: p, clientX: 170, clientY: 60 })).toBe(false);
    expect(isOnPendingSelection({ target: p, clientX: 130, clientY: 80.5 })).toBe(false);
  });

  it('does not count a press on something outside the viewer drawn over it', () => {
    stubHighlights();
    setPendingSelection(owner, [
      withRect(rangeOver(text, 4, 9), { left: 100, top: 50, width: 60, height: 20 }),
    ]);
    const popover = document.createElement('div');
    document.body.appendChild(popover);
    expect(isOnPendingSelection({ target: popover, clientX: 130, clientY: 60 })).toBe(false);
    popover.remove();
  });

  it('still recognizes the mark the viewer falls back to', () => {
    const mark = document.createElement('mark');
    mark.className = 'selection-highlight';
    const inner = document.createElement('strong');
    mark.appendChild(inner);
    owner.appendChild(mark);
    expect(isOnPendingSelection({ target: inner, clientX: 0, clientY: 0 })).toBe(true);
  });
});

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

describe('isWebKitEngine', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is Safari and WKWebView, not Chromium or Edge', () => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get');
    ua.mockReturnValue(SAFARI_UA);
    expect(isWebKitEngine()).toBe(true);
    // The desktop app's WKWebView says neither Safari nor Version.
    ua.mockReturnValue(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    );
    expect(isWebKitEngine()).toBe(true);
    ua.mockReturnValue(CHROME_UA);
    expect(isWebKitEngine()).toBe(false);
    ua.mockReturnValue(`${CHROME_UA} Edg/145.0.0.0`);
    expect(isWebKitEngine()).toBe(false);
    ua.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0');
    expect(isWebKitEngine()).toBe(false);
  });
});

describe('highlightMayNotPaint (WebKit bugs 290307 / 320445)', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI_UA);
  });
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('is never true outside WebKit, which paints such text', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROME_UA);
    document.body.innerHTML = '<ul><li>Parent item<ul><li>Child item</li></ul></li></ul>';
    expect(highlightMayNotPaint(textRange(document.body, 'Parent'))).toBe(false);
  });

  function textRange(root: HTMLElement, needle: string): Range {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n as Text).data.indexOf(needle);
      if (i >= 0) return rangeOver(n as Text, i, i + needle.length);
    }
    throw new Error(`no ${needle}`);
  }

  it('flags a tight list item whose text sits beside its nested list', () => {
    document.body.innerHTML = '<ul><li>Parent item<ul><li>Child item</li></ul></li></ul>';
    expect(highlightMayNotPaint(textRange(document.body, 'Parent'))).toBe(true);
    // The child's own text has no block sibling.
    expect(highlightMayNotPaint(textRange(document.body, 'Child'))).toBe(false);
  });

  it('flags formatted text in such an item too, and a range that only passes through it', () => {
    document.body.innerHTML =
      '<p>Before</p><ul><li>Parent <em>item</em><ul><li>Child</li></ul></li></ul>';
    expect(highlightMayNotPaint(textRange(document.body, 'item'))).toBe(true);
    const range = document.createRange();
    range.setStart(document.querySelector('p')!.firstChild!, 0);
    range.setEnd(document.querySelector('ul ul li')!.firstChild!, 5);
    expect(highlightMayNotPaint(range)).toBe(true);
  });

  it('is false for a list item whose text was given a box, which holds that text alone', () => {
    document.body.innerHTML =
      '<ul><li>Parent <em>item</em>\n<ul><li>Child item</li></ul>\n and after</li><li><p>Loose</p>\n<ul><li>Low</li></ul></li></ul>';
    boxListText(document.body);
    for (const words of ['Parent', 'item', 'and after', 'Child', 'Loose']) {
      expect(highlightMayNotPaint(textRange(document.body, words)), words).toBe(false);
    }
    const boxes = [...document.querySelectorAll(`[${TEXT_BOX_ATTR}]`)];
    expect(boxes.map((b) => b.textContent!.trim())).toEqual(['Parent item', 'and after']);
  });

  it('gives no text a box beside a paragraph, heading or rule, whose margins would change', () => {
    const html =
      '<ul><li>Raw <b>HTML</b><p>with a paragraph</p>after</li>' +
      '<li><h3>Title</h3>text<ul><li>child</li></ul></li>' +
      '<li><hr>text<ul><li>child</li></ul></li></ul>';
    document.body.innerHTML = html;
    boxListText(document.body);
    expect(document.body.innerHTML).toBe(html);
  });

  it('boxes the text beside an image drawn as a block, and not the image', () => {
    document.body.innerHTML =
      '<ul><li>Some words <img style="display: block"> and more</li><li>One <i>line</i></li></ul>';
    boxListText(document.body);
    expect(highlightMayNotPaint(textRange(document.body, 'Some'))).toBe(false);
    expect(document.querySelectorAll(`[${TEXT_BOX_ATTR}]`)).toHaveLength(2);
    expect(document.querySelector('img')!.parentElement!.tagName).toBe('LI');
  });

  it('gives no text a box outside WebKit', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROME_UA);
    const html = '<ul><li>Parent item<ul><li>Child item</li></ul></li></ul>';
    document.body.innerHTML = html;
    boxListText(document.body);
    expect(document.body.innerHTML).toBe(html);
  });

  it('leaves ordinary paragraphs and loose list items alone', () => {
    document.body.innerHTML =
      '<p>Plain <strong>bold</strong> text</p><ul><li><p>Loose item</p><ul><li>Child</li></ul></li></ul>';
    expect(highlightMayNotPaint(textRange(document.body, 'Plain'))).toBe(false);
    expect(highlightMayNotPaint(textRange(document.body, 'bold'))).toBe(false);
    expect(highlightMayNotPaint(textRange(document.body, 'Loose'))).toBe(false);
  });

  it('flags bare text directly in a flex container, not text in its element children', () => {
    document.body.innerHTML = '<div style="display: flex"><span>in a span</span>bare text</div>';
    expect(highlightMayNotPaint(textRange(document.body, 'bare'))).toBe(true);
    // A range over both: the span's text, checked first, must not decide for
    // the bare text after it.
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('div')!);
    expect(highlightMayNotPaint(range)).toBe(true);
  });
});

describe('a press on a code chip the selection covers whole', () => {
  it("counts as on the selection even off the range's line boxes", () => {
    stubHighlights();
    const owner = document.createElement('div');
    owner.innerHTML = `<p>Run <code ${SELECTED_CHIP_ATTR}="">npm ci</code> now</p>`;
    document.body.appendChild(owner);
    const chipText = owner.querySelector('code')!.firstChild as Text;
    setPendingSelection(owner, [rangeOver(chipText, 0, 6)]);
    try {
      expect(
        isOnPendingSelection({ target: owner.querySelector('code'), clientX: -50, clientY: -50 }),
      ).toBe(true);
    } finally {
      clearPendingSelection(owner);
      owner.remove();
      vi.unstubAllGlobals();
    }
  });
});
