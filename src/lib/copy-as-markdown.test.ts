// @vitest-environment jsdom

import { describe, it, expect, beforeEach } from 'vitest';
import {
  rangeFromLiveSelection,
  rangeFromPaintedSelection,
  resolveSelectionMarkdown,
} from './copy-as-markdown';
import { clearPendingSelection, setPendingSelection } from './selection-mark';

beforeEach(() => {
  document.body.innerHTML = '';
});

/** Render-shaped HTML: blocks carry the span the pipeline annotates them with. */
function mount(html: string): HTMLElement {
  document.body.innerHTML = `<div id="prose">${html}</div>`;
  return document.getElementById('prose')!;
}

describe('resolveSelectionMarkdown', () => {
  const source =
    'The migration runs in **three phases**, starting now.\n\nSecond paragraph here.\n';

  it('slices the file itself when the selection covers a whole block', () => {
    const container = mount(
      '<p data-src-start="0" data-src-end="52">The migration runs in <strong>three phases</strong>, starting now.</p>',
    );
    const p = container.querySelector('p')!;
    const range = document.createRange();
    range.selectNodeContents(p);

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result).not.toBeNull();
    expect(result!.exact).toBe(true);
    // Byte-identical to the document, delimiters and all.
    expect(result!.markdown).toBe(source.slice(0, 52));
  });

  it('rebuilds from the fragment when the selection is ragged', () => {
    const container = mount(
      '<p data-src-start="0" data-src-end="52">The migration runs in <strong>three phases</strong>, starting now.</p>',
    );
    const strong = container.querySelector('strong')!;
    const text = container.querySelector('p')!.lastChild!;
    const range = document.createRange();
    range.setStart(strong.firstChild!, 6); // mid-way through "three phases"
    range.setEnd(text, 10); // ', starting'

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result).not.toBeNull();
    expect(result!.exact).toBe(false);
    // Exactly what was highlighted, with its formatting, and nothing more.
    expect(result!.markdown).toBe('**phases**, starting');
  });

  it('slices both blocks when the selection spans two of them exactly', () => {
    const container = mount(
      '<p data-src-start="0" data-src-end="52">First</p>' +
        '<p data-src-start="54" data-src-end="77">Second paragraph here.</p>',
    );
    const [first, second] = Array.from(container.querySelectorAll('p'));
    const range = document.createRange();
    range.setStart(first.firstChild!, 0);
    range.setEnd(second.firstChild!, second.textContent!.length);

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result!.exact).toBe(true);
    expect(result!.markdown).toBe(source.slice(0, 77));
  });

  it('refuses to slice when the blocks are out of source order', () => {
    // GFM footnotes render their definitions at the end of the document
    // whatever their position in the file, so DOM order and source order come
    // apart. Slicing from the first block's start to the last one's end would
    // hand back a stretch of the file the reader never highlighted, and drop
    // one they did.
    const footnoted = 'Para A.\n\n[^1]: Note text.\n\nPara B with ref[^1].\n';
    const container = mount(
      '<p data-src-start="0" data-src-end="7">Para A.</p>' +
        '<p data-src-start="27" data-src-end="47">Para B with ref.</p>' +
        '<li data-src-start="9" data-src-end="25">Note text.</li>',
    );
    const first = container.querySelector('p')!;
    const footnote = container.querySelector('li')!;
    const range = document.createRange();
    range.setStart(first.firstChild!, 0);
    range.setEnd(footnote.firstChild!, footnote.textContent!.length);

    const result = resolveSelectionMarkdown(range, container, footnoted);
    expect(result).not.toBeNull();
    expect(result!.exact).toBe(false);
    expect(result!.markdown).not.toBe(footnoted.slice(0, 25));
    // Whatever it hands back is built from what was on screen, so the body
    // paragraph the reader highlighted is in it.
    expect(result!.markdown).toContain('Para B with ref');
  });

  it('refuses to slice when unselected source sits between the selected blocks', () => {
    // Two GFM footnote definitions render together at the end of the document
    // whatever their position in the file. Between them in the SOURCE sits a
    // paragraph that renders above them, so a slice from the first to the
    // second would hand back that paragraph too. A monotonic run is not enough
    // to see this: the two footnotes are in order relative to each other.
    const source = 'Para A.[^1]\n\n[^1]: Note one.\n\nPara B.[^2]\n\n[^2]: Note two.\n';
    const container = mount(
      '<p data-src-start="0" data-src-end="11">Para A.<sup><a>1</a></sup></p>' +
        '<p data-src-start="30" data-src-end="41">Para B.<sup><a>2</a></sup></p>' +
        '<section><ol>' +
        '<li data-src-start="13" data-src-end="28"><p>Note one. <a>↩</a></p></li>' +
        '<li data-src-start="43" data-src-end="58"><p>Note two. <a>↩</a></p></li>' +
        '</ol></section>',
    );
    const [first, second] = Array.from(container.querySelectorAll('li'));
    const range = document.createRange();
    range.setStart(first.querySelector('p')!.firstChild!, 0);
    const back = second.querySelector('a')!.firstChild!;
    range.setEnd(back, back.textContent!.length);

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result).not.toBeNull();
    expect(result!.exact).toBe(false);
    expect(result!.markdown).not.toContain('Para B');
  });

  it('still slices a run of list items whose list is annotated around them', () => {
    // A list and its items both carry spans. The list overlaps any slice of
    // its items, and must not be mistaken for unselected source.
    const source = '- item one\n\n- item two\n\n- item three\n';
    const container = mount(
      '<ul data-src-start="0" data-src-end="36">' +
        '<li data-src-start="0" data-src-end="10"><p>item one</p></li>' +
        '<li data-src-start="12" data-src-end="22"><p>item two</p></li>' +
        '<li data-src-start="24" data-src-end="36"><p>item three</p></li>' +
        '</ul>',
    );
    const [first, second] = Array.from(container.querySelectorAll('li'));
    const range = document.createRange();
    range.setStart(first.firstChild!.firstChild!, 0);
    range.setEnd(second.firstChild!.firstChild!, 'item two'.length);

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result).toEqual({ markdown: '- item one\n\n- item two', exact: true });
  });

  it('returns null for a collapsed selection', () => {
    const container = mount('<p data-src-start="0" data-src-end="52">Text</p>');
    const range = document.createRange();
    range.setStart(container.querySelector('p')!.firstChild!, 2);
    range.collapse(true);
    expect(resolveSelectionMarkdown(range, container, source)).toBeNull();
  });

  it('rebuilds when a block carries no span, rather than giving up', () => {
    // Frontmatter, mermaid and blocks inside a blockquote are deliberately
    // unannotated; they still have to copy as something.
    const container = mount('<div class="doc-frontmatter">title: x</div>');
    const div = container.querySelector('div')!;
    const range = document.createRange();
    range.selectNodeContents(div);

    const result = resolveSelectionMarkdown(range, container, source);
    expect(result).not.toBeNull();
    expect(result!.exact).toBe(false);
    expect(result!.markdown).toContain('title: x');
  });
});

describe('resolveSelectionMarkdown with blank formatting', () => {
  it('copies whitespace-only emphasis as the whitespace, not as delimiters', () => {
    const container = mount('<p>foo <em> </em>bar baz.</p>');
    const p = container.querySelector('p')!;
    const range = document.createRange();
    range.setStart(p.firstChild!, 0);
    range.setEnd(p.lastChild!, 3); // through "bar"

    const result = resolveSelectionMarkdown(range, container, 'foo * *bar baz.\n');
    expect(result!.markdown).toBe('foo bar');
  });
});

describe('rangeFromPaintedSelection', () => {
  it('spans the painted highlight ranges, first to last', () => {
    const container = mount('<p>The migration runs here now.</p><p>Second block.</p>');
    const [first, second] = Array.from(
      container.querySelectorAll('p'),
      (p) => p.firstChild as Text,
    );
    const a = document.createRange();
    a.setStart(first, 4);
    a.setEnd(first, first.data.length);
    const b = document.createRange();
    b.setStart(second, 0);
    b.setEnd(second, 6);
    setPendingSelection(container, [a, b]);
    try {
      expect(rangeFromPaintedSelection(container)!.toString()).toBe(
        'migration runs here now.Second',
      );
    } finally {
      clearPendingSelection(container);
    }
  });

  it('spans from the first painted mark to the last', () => {
    const container = mount(
      '<p data-src-start="0" data-src-end="52">The <mark class="selection-highlight">migration</mark> runs ' +
        '<mark class="selection-highlight">here</mark> now.</p>',
    );
    const range = rangeFromPaintedSelection(container)!;
    expect(range.toString()).toBe('migration runs here');
  });

  it('returns null when nothing is painted', () => {
    expect(rangeFromPaintedSelection(mount('<p>Nothing selected</p>'))).toBeNull();
  });
});

describe('rangeFromLiveSelection', () => {
  function select(node: Node, start: number, end: number) {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  it('copies the native range when it lies inside the container', () => {
    const container = mount('<p>The migration runs now.</p>');
    select(container.querySelector('p')!.firstChild!, 4, 13);

    const range = rangeFromLiveSelection(container)!;
    expect(range.toString()).toBe('migration');
    // A copy, so the next tap moving the selection leaves it alone.
    expect(range).not.toBe(document.getSelection()!.getRangeAt(0));
  });

  it('returns null for a collapsed selection', () => {
    const container = mount('<p>The migration runs now.</p>');
    select(container.querySelector('p')!.firstChild!, 4, 4);
    expect(rangeFromLiveSelection(container)).toBeNull();
  });

  it('returns null for a selection outside the container', () => {
    const container = mount('<p>The migration runs now.</p>');
    const outside = document.createElement('p');
    outside.textContent = 'Elsewhere on the page';
    document.body.appendChild(outside);
    select(outside.firstChild!, 0, 9);
    expect(rangeFromLiveSelection(container)).toBeNull();
  });
});
