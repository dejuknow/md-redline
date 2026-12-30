// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveSelection } from './selection-resolver';

// jsdom's Range doesn't implement getBoundingClientRect — stub it.
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      toJSON: () => {},
    }) as DOMRect;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

function mockSelection(
  opts: {
    collapsed?: boolean;
    text?: string;
    range?: Range;
  } | null,
) {
  const sel = opts
    ? {
        isCollapsed: opts.collapsed ?? false,
        toString: () => opts.text ?? '',
        getRangeAt: () => opts.range!,
        rangeCount: opts.range ? 1 : 0,
      }
    : null;
  vi.spyOn(window, 'getSelection').mockReturnValue(sel as unknown as Selection);
}

describe('resolveSelection', () => {
  it('returns null when no selection', () => {
    mockSelection(null);
    const container = document.createElement('div');
    expect(resolveSelection(container)).toBeNull();
  });

  it('returns null when selection is collapsed', () => {
    mockSelection({ collapsed: true, text: '' });
    const container = document.createElement('div');
    expect(resolveSelection(container)).toBeNull();
  });

  it('returns null when text is less than 2 chars', () => {
    document.body.innerHTML = '<div id="root">A</div>';
    const container = document.getElementById('root')!;
    const textNode = container.firstChild!;

    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 1);

    mockSelection({ text: 'A', range });
    expect(resolveSelection(container)).toBeNull();
  });

  it('clamps the start to real text when the first block has none', () => {
    // getVisibleTextOffset walks text nodes and returns the container's total
    // length when it never meets the node it was given, so clamping to
    // (container, 0) in front of a childless first block reported the END of
    // the document as the selection's offset.
    document.body.innerHTML =
      '<div id="page"><div id="root"><hr><p>Alpha beta gamma.</p></div><div id="after">tail</div></div>';
    const container = document.getElementById('root')!;
    const para = container.querySelector('p')!.firstChild!;
    const outside = document.getElementById('after')!.firstChild!;

    const range = document.createRange();
    range.setStartBefore(container.firstChild!);
    range.setEnd(outside, 4);

    mockSelection({ text: 'Alpha beta gamma.tail', range });

    const result = resolveSelection(container);
    expect(result).not.toBeNull();
    expect(result!.offset).toBe(0);
    expect(para.textContent).toContain('Alpha');
  });

  it('keeps the blank line between blocks that Selection.toString reports', () => {
    // Range.toString() collapses a block boundary to a single newline while
    // Selection.toString() reports the blank line. That string is the comment's
    // stored anchor and the text/plain clipboard flavour, and in markdown one
    // newline is a soft break: two paragraphs would paste back as one.
    document.body.innerHTML = '<div id="root"><p>Para one text.</p><p>Para two text.</p></div>';
    const container = document.getElementById('root')!;
    const first = container.firstChild!.firstChild!;
    const second = container.lastChild!.firstChild!;

    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(second, second.textContent!.length);

    mockSelection({ text: 'Para one text.\n\nPara two text.', range });

    const result = resolveSelection(container);
    expect(result!.text).toBe('Para one text.\n\nPara two text.');
  });

  it('resolves a drag that ends outside the container, clamped to it', () => {
    // Releasing the mouse in the sheet's empty area leaves the range ending
    // outside the prose, so its common ancestor is a layout wrapper ABOVE the
    // container. Rejecting on containment threw the whole selection away: no
    // pill, no painted mark, and a right-click that fell through to the
    // browser's menu.
    document.body.innerHTML =
      '<div id="page"><div id="root">The quick brown fox jumps over the lazy dog</div><div id="after">trailing</div></div>';
    const container = document.getElementById('root')!;
    const textNode = container.firstChild!;
    const outside = document.getElementById('after')!.firstChild!;

    const range = document.createRange();
    range.setStart(textNode, 4);
    range.setEnd(outside, 8);

    mockSelection({ text: 'quick brown fox jumps over the lazy dogtrailing', range });

    const result = resolveSelection(container);
    expect(result).not.toBeNull();
    expect(result!.text).toBe('quick brown fox jumps over the lazy dog');
  });

  it('returns null when the selection does not touch the container at all', () => {
    document.body.innerHTML =
      '<div id="page"><div id="root">inside text</div><div id="after">outside text</div></div>';
    const container = document.getElementById('root')!;
    const outside = document.getElementById('after')!.firstChild!;

    const range = document.createRange();
    range.setStart(outside, 0);
    range.setEnd(outside, 7);

    mockSelection({ text: 'outside', range });
    expect(resolveSelection(container)).toBeNull();
  });

  it('returns correct contextBefore and contextAfter for a mid-document selection', () => {
    const content = 'The quick brown fox jumps over the lazy dog and then some more text follows';
    document.body.innerHTML = `<div id="root">${content}</div>`;
    const container = document.getElementById('root')!;
    const textNode = container.firstChild!;

    // Select "fox jumps"
    const selStart = content.indexOf('fox jumps');
    const selEnd = selStart + 'fox jumps'.length;

    const range = document.createRange();
    range.setStart(textNode, selStart);
    range.setEnd(textNode, selEnd);

    mockSelection({ text: 'fox jumps', range });

    const result = resolveSelection(container);
    expect(result).not.toBeNull();
    expect(result!.text).toBe('fox jumps');
    expect(result!.contextBefore).toBe(content.slice(Math.max(0, selStart - 40), selStart));
    expect(result!.contextAfter).toBe(content.slice(selEnd, selEnd + 40));
    expect(result!.offset).toBe(selStart);
  });

  it('handles leading whitespace in selection correctly', () => {
    // Simpler: content "Hello  World Goodbye"
    document.body.innerHTML = '<div id="root">Hello  World Goodbye</div>';
    const container2 = document.getElementById('root')!;
    const textNode2 = container2.firstChild!;

    // Select "  World" (positions 5-12) — raw has leading spaces, trim gives "World"
    const range = document.createRange();
    range.setStart(textNode2, 5);
    range.setEnd(textNode2, 12);

    mockSelection({ text: '  World', range });

    const result = resolveSelection(container2);
    expect(result).not.toBeNull();
    // Trimmed text should be "World"
    expect(result!.text).toBe('World');
    // Leading whitespace is 2 chars, so adjustedStart = 5 + 2 = 7
    // contextBefore should be content[max(0, 7-40) .. 7] = "Hello  "
    expect(result!.contextBefore).toBe('Hello  ');
    // selEnd = 7 + 5 = 12, contextAfter = content[12..52] = " Goodbye"
    expect(result!.contextAfter).toBe(' Goodbye');
    expect(result!.offset).toBe(7);
  });

  it("leaves the editor's margin marks out of a whole-line selection", () => {
    // Edit mode draws a heading's hashes and a bullet's dash in the margin.
    // A triple-click selects the whole line, mark included, and the browser's
    // own string keeps it: "#Title" is in neither the rendered view nor the
    // file, so the comment could not be placed.
    document.body.innerHTML =
      '<div id="root"><div class="cm-content">' +
      '<div class="cm-line"><span class="cm-md-mark-margin">#</span>Title here</div>' +
      '<div class="cm-line"><span class="cm-md-bullet-source">- </span>First item</div>' +
      '</div></div>';
    const container = document.getElementById('root')!;
    const lines = container.querySelectorAll('.cm-line');
    const range = document.createRange();
    range.setStart(lines[0], 0);
    range.setEnd(lines[1], 2);
    mockSelection({ text: '#Title here\n- First item', range });

    const result = resolveSelection(container);
    expect(result!.text).toBe('Title here\nFirst item');
    expect(result!.offset).toBe(0);
    expect(result!.contextAfter).toBe('');
  });

  it("leaves an ordered item's number out, as the rendered view's counter is", () => {
    document.body.innerHTML =
      '<div id="root"><div class="cm-content">' +
      '<div class="cm-line"><span class="cm-md-num">1.</span>Step one</div>' +
      '<div class="cm-line"><span class="cm-md-num">2.</span>Step two</div>' +
      '</div></div>';
    const container = document.getElementById('root')!;
    const lines = container.querySelectorAll('.cm-line');
    const range = document.createRange();
    range.setStart(lines[0].lastChild!, 5);
    range.setEnd(lines[1].lastChild!, 4);
    mockSelection({ text: 'one\n2.Step', range });

    expect(resolveSelection(container)!.text).toBe('one\nStep');
  });

  it("leaves a loose item's spacing strut out, whichever marker the item has", () => {
    // The strut holds a zero-width space, which is not in the file: kept in
    // the anchor, a selection reaching into a loose item was refused.
    const strut = '<span class="cm-md-loose-strut"><span>\u200b</span></span>';
    document.body.innerHTML =
      '<div id="root"><div class="cm-content">' +
      `<div class="cm-line">${strut}<span class="cm-md-num">1.</span>Step one</div>` +
      '<div class="cm-line"><br></div>' +
      `<div class="cm-line">${strut}<span class="cm-md-bullet"></span>Item two</div>` +
      '</div></div>';
    const container = document.getElementById('root')!;
    const lines = container.querySelectorAll('.cm-line');
    const range = document.createRange();
    range.setStart(lines[0].lastChild!, 5);
    range.setEnd(lines[2].lastChild!, 4);
    mockSelection({ text: 'one\n\n\u200bItem', range });

    const result = resolveSelection(container)!;
    expect(result.text).toBe('one\n\nItem');
    expect(result.offset).toBe(5);
    expect(result.contextBefore).toBe('Step ');
  });

  it('leaves out the footnote numbers and arrows the page adds (#194)', () => {
    const call = (n: string) => `<sup><a data-footnote-ref="">${n}</a></sup>`;
    document.body.innerHTML =
      `<div id="root"><p>See one${call('10')} and 10 two${call('2')}.</p>` +
      '<section data-footnotes=""><h2 class="sr-only">Footnotes</h2><ol><li>' +
      '<p>A note. <a data-footnote-backref="">↩<sup>2</sup></a></p></li></ol></section></div>';
    const container = document.getElementById('root')!;
    const [para, note] = [...container.querySelectorAll('p')];
    const [ten] = [...container.querySelectorAll('[data-footnote-ref]')].map((a) => a.firstChild!);
    const read = (from: Node, a: number, to: Node, b: number, text?: string) => {
      const range = document.createRange();
      range.setStart(from, a);
      range.setEnd(to, b);
      mockSelection({ text: text ?? range.toString(), range });
      const info = resolveSelection(container);
      return info && [info.text, info.shown, info.offset, info.contextBefore, info.contextAfter];
    };
    const words = para.childNodes;
    expect(read(words[0], 4, words[2], 4)).toEqual([
      'one and',
      'one10 and',
      4,
      'See ',
      ' 10 two.A note. ',
    ]);
    // From, or up to, the middle of a number.
    expect(read(ten, 1, words[2], 7)).toEqual([
      'and 10',
      '0 and 10',
      8,
      'See one ',
      ' two.A note. ',
    ]);
    expect(read(words[0], 4, ten, 1)?.slice(0, 3)).toEqual(['one', 'one1', 4]);
    expect(read(ten, 0, ten, 2)).toBeNull();
    // The browser's own line breaks are kept, wherever the arrows were.
    const whole = 'one10 and 10 two2.\n\nFootnotes\nA note. ↩2\n';
    expect(read(words[0], 4, note, 2, whole)?.slice(0, 2)).toEqual([
      'one and 10 two.\n\nA note.',
      whole.trim(),
    ]);
    // No number in it: nothing to tell apart.
    expect(read(words[2], 1, words[2], 4)?.slice(0, 2)).toEqual(['and', undefined]);
  });

  it('says how much of it the diff shows as deleted (#211)', () => {
    document.body.innerHTML =
      '<div id="root"><p>First words</p><div class="rendered-diff-removed" data-diff-part="removed"><p>old words</p></div><p>last words</p></div>';
    const container = document.getElementById('root')!;
    const [first, old, last] = [...container.querySelectorAll('p')].map((p) => p.firstChild!);
    const deleted = (from: Node, a: number, to: Node, b: number) => {
      const range = document.createRange();
      range.setStart(from, a);
      range.setEnd(to, b);
      mockSelection({ text: range.toString(), range });
      return resolveSelection(container)!.deleted;
    };
    expect(deleted(old, 4, old, 9)).toBe('all');
    expect(deleted(first, 6, last, 4)).toBe('part');
    // Dragged from the end of the block above: only layout around it, no words.
    expect(deleted(first, 11, old, 9)).toBe('all');
    expect(deleted(first, 0, first, 5)).toBeUndefined();
    expect(deleted(last, 0, last, 4)).toBeUndefined();
    // A triple-click ends at the start of the block below, taking none of it.
    expect(deleted(first, 0, old, 0)).toBeUndefined();
    // Not on the class alone: a document can have it, and the editor's own
    // deleted lines are passed over, not selected.
    container.querySelector('div')!.removeAttribute('data-diff-part');
    expect(deleted(old, 4, old, 9)).toBeUndefined();
    expect(deleted(first, 6, last, 4)).toBeUndefined();
  });
});
