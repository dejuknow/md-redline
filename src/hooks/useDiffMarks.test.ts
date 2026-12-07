// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { diffMarksFrom, measureDiffMarks } from './useDiffMarks';

function rect(top: number, height: number): DOMRect {
  return {
    top,
    height,
    bottom: top + height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
  } as DOMRect;
}

function block(cls: string, index: number, top: number, height: number, text: string) {
  const el = document.createElement('div');
  el.className = cls;
  el.dataset.diffPart = cls.endsWith('removed') ? 'removed' : 'added';
  el.dataset.chunkIndex = String(index);
  el.textContent = text;
  el.getBoundingClientRect = () => rect(top, height);
  return el;
}

function containerWith(children: HTMLElement[], scrollHeight = 1000, scrollTop = 0) {
  const c = document.createElement('div');
  c.getBoundingClientRect = () => rect(0, 500);
  Object.defineProperty(c, 'scrollHeight', { value: scrollHeight });
  c.scrollTop = scrollTop;
  for (const ch of children) c.appendChild(ch);
  document.body.appendChild(c);
  return c;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('measureDiffMarks', () => {
  it('folds a removed block and the added one after it into one mark', () => {
    const c = containerWith([
      block('rendered-diff-removed', 0, 100, 50, 'old words'),
      block('rendered-diff-added', 0, 150, 100, '  new\n  words  '),
    ]);
    const [m] = measureDiffMarks(c);
    expect(m.index).toBe(0);
    expect(m.y01).toBeCloseTo(0.1);
    expect(m.h01).toBeCloseTo(0.15);
    expect(m.parts).toEqual([
      { type: 'removed', height: 50 },
      { type: 'added', height: 100 },
    ]);
    expect(m.label).toBe('Changed: new words');
  });

  it('names a pure addition or removal, and measures in scroll content', () => {
    const c = containerWith(
      [
        block('rendered-diff-removed', 1, 300, 20, 'gone'),
        block('rendered-diff-added', 0, 10, 20, 'x'.repeat(80)),
      ],
      2000,
      200,
    );
    const marks = measureDiffMarks(c);
    expect(marks.map((m) => m.index)).toEqual([0, 1]);
    expect(marks[0].label).toBe(`Added: ${'x'.repeat(60)}…`);
    expect(marks[0].y01).toBeCloseTo(210 / 2000);
    expect(marks[1].label).toBe('Removed: gone');
    expect(marks[1].y01).toBeCloseTo(500 / 2000);
  });

  it('finds nothing in a diff without changes', () => {
    expect(measureDiffMarks(containerWith([]))).toEqual([]);
  });
});

describe('measureDiffMarks edge cases', () => {
  it('cuts the label by code point and ignores other chunk-indexed elements', () => {
    const stray = document.createElement('span');
    stray.dataset.chunkIndex = '0';
    stray.getBoundingClientRect = () => rect(900, 50);
    const text = `${'a'.repeat(59)}😀 tail`;
    const c = containerWith([block('rendered-diff-added', 0, 100, 20, text), stray]);
    const [m] = measureDiffMarks(c);
    expect(m.parts).toEqual([{ type: 'added', height: 20 }]);
    expect(m.label).toBe(`Added: ${'a'.repeat(59)}😀…`);
  });
});

describe('measureDiffMarks on raw rows', () => {
  function row(
    type: 'removed' | 'added',
    index: number,
    top: number,
    lineNo: string,
    text: string,
  ) {
    const el = document.createElement('div');
    el.className = `raw-line raw-line-diff-${type}`;
    el.dataset.diffPart = type;
    el.dataset.chunkIndex = String(index);
    el.innerHTML = `<span class="raw-line-number">${lineNo}</span><span class="raw-line-content">${text}</span>`;
    el.getBoundingClientRect = () => rect(top, 20);
    return el;
  }

  it('folds runs of one kind into one part and leaves the line number out of the label', () => {
    const c = containerWith([
      row('removed', 0, 100, '', 'old one'),
      row('removed', 0, 120, '', 'old two'),
      row('added', 0, 140, '7', 'new one'),
      row('added', 0, 160, '8', 'new two'),
      row('added', 0, 180, '9', 'new three'),
    ]);
    const [m] = measureDiffMarks(c);
    expect(m.parts).toEqual([
      { type: 'removed', height: 40 },
      { type: 'added', height: 60 },
    ]);
    expect(m.y01).toBeCloseTo(0.1);
    expect(m.h01).toBeCloseTo(0.1);
    expect(m.label).toBe('Changed: new one');
  });
});

describe('measureDiffMarks raw labels', () => {
  function rawRow(type: 'removed' | 'added', top: number, html: string) {
    const el = document.createElement('div');
    el.dataset.diffPart = type;
    el.dataset.chunkIndex = '0';
    el.innerHTML = `<span class="raw-line-number">1</span><span class="raw-line-content">${html}</span>`;
    el.getBoundingClientRect = () => rect(top, 20);
    return el;
  }

  it('skips blank rows and comment markers for the label', () => {
    const c = containerWith([
      rawRow('added', 100, ''),
      rawRow(
        'added',
        120,
        'New text <span class="raw-comment-marker"><span class="raw-marker-pill">Dennis: hi</span><span class="raw-marker-json">&lt;!-- @comment{} --&gt;</span></span> here',
      ),
    ]);
    const [m] = measureDiffMarks(c);
    expect(m.label).toBe('Added: New text here');
    // The marker stays in the document; only the label leaves it out.
    expect(c.querySelector('.raw-comment-marker')).not.toBeNull();
  });
});

describe('diffMarksFrom', () => {
  it('calls a change with a rewritten line Changed, drawn as its added half', () => {
    const [m] = diffMarksFrom(
      [
        { index: 0, part: 'modified', top: 100, height: 20, text: 'New words' },
        { index: 0, part: 'added', top: 120, height: 20, text: 'More' },
      ],
      1000,
    );
    expect(m.label).toBe('Changed: New words');
    expect(m.parts).toEqual([{ type: 'added', height: 40 }]);
    expect(m.y01).toBe(0.1);
    expect(m.h01).toBe(0.04);
  });
});
