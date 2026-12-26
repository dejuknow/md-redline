// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { cursorCharLeft, cursorCharRight } from '@codemirror/commands';
import {
  richMarkdown,
  setFocus,
  openLineField,
  quietReveal,
  caretOffSpans,
  visibleTextStart,
} from './richMarkdown';
import { blockWidgets, richContext } from './blockWidgets';
import { commentLayer } from './comments';
import { softBreaks } from './softBreaks';
import { imageHtml, imageSpan } from './inlineImages';
import { syntaxTree } from '@codemirror/language';

// jsdom's Range has no geometry, which CodeMirror's measuring asks for.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}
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

const FILE = '/docs/spec/readme.md';

function make(doc: string, keepLineBreaks = false, extra: Extension = []) {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        openLineField,
        markdown({ base: markdownLanguage }),
        richContext.of({ filePath: FILE, keepLineBreaks }),
        commentLayer(),
        blockWidgets(),
        richMarkdown(),
        extra,
      ],
    }),
    parent: document.body,
  });
}

const images = (v: EditorView) => [
  ...v.contentDOM.querySelectorAll<HTMLImageElement>('img.cm-md-image'),
];
/** The text the editor draws, without the caret buffers. */
const shown = (v: EditorView) => v.contentDOM.textContent ?? '';
const focusAt = (v: EditorView, anchor: number, head = anchor) =>
  v.dispatch({ effects: setFocus.of(true), selection: { anchor, head } });

describe('images in a line', () => {
  it('draws an image mid-sentence as the reading view does, with its source hidden', () => {
    const doc = 'Before ![a photo](pics/photo.png "Title") after.';
    const v = make(doc);
    const [img] = images(v);
    expect(img).toBeDefined();
    expect(img.getAttribute('alt')).toBe('a photo');
    expect(img.getAttribute('title')).toBe('Title');
    // Resolved against the open file, as rewriteLocalUrls does for the page.
    expect(img.getAttribute('src')).toContain('/api/asset?path=');
    expect(decodeURIComponent(img.getAttribute('src')!)).toContain('/docs/spec/pics/photo.png');
    expect(shown(v)).toBe('Before after.');
    v.destroy();
  });

  it('is the same element the reading pipeline makes', () => {
    const src = '<img src="icon.svg" width="30" align="center" />';
    const html = imageHtml(src, FILE)!;
    const t = document.createElement('template');
    t.innerHTML = html;
    const img = t.content.querySelector('img')!;
    expect(img.getAttribute('width')).toBe('30');
    expect(img.getAttribute('align')).toBe('center');
    expect(decodeURIComponent(img.getAttribute('src')!)).toContain('/docs/spec/icon.svg');
    // What the sanitizer drops stays dropped.
    const risky = imageHtml('<img src="x.png" onerror="alert(1)" style="width:9px">', FILE)!;
    expect(risky).not.toMatch(/onerror|style/);
  });

  it('draws a badge (an image inside a link), hiding the link syntax too', () => {
    const doc = 'See [![build](badge.png)](https://example.test/ci) here.';
    const v = make(doc);
    const [img] = images(v);
    expect(img.getAttribute('alt')).toBe('build');
    expect(img.closest('.cm-md-link')).not.toBeNull();
    expect(shown(v)).not.toContain('example.test');
    expect(shown(v)).toBe('See here.');
    v.destroy();
  });

  it('draws an HTML <img> in a heading, with the attributes the sanitizer keeps', () => {
    const doc = '# <img src="public/favicon.svg" width="30" align="center" /> md-redline';
    const v = make(doc);
    const [img] = images(v);
    expect(img.getAttribute('width')).toBe('30');
    expect(img.getAttribute('align')).toBe('center');
    expect(decodeURIComponent(img.getAttribute('src')!)).toContain('/docs/spec/public/favicon.svg');
    expect(shown(v)).toBe('md-redline');
    v.destroy();
  });

  it('draws an HTML block that is only an image, and leaves HTML nothing closes as source', () => {
    const v = make('<img src="a.png" width="20">\n\nSome <kbd>Ctrl</kbd> text.\n\n<details>x');
    expect(images(v)).toHaveLength(1);
    expect(v.contentDOM.querySelector('.cm-md-html-image')).not.toBeNull();
    expect(shown(v)).toContain('Some Ctrl text');
    expect(shown(v)).toContain('<details>x');
    v.destroy();
  });

  it('draws images in list items, quotes and headings', () => {
    const v = make(
      '- item ![one](a.png)\n\n> quote <img src="b.png" alt="two">\n\n## Head ![three](c.png)',
    );
    expect(images(v).map((i) => i.getAttribute('alt'))).toEqual(['one', 'two', 'three']);
    v.destroy();
  });

  it('leaves images in code, and a reference image with no definition, as source', () => {
    const v = make('`![a](a.png)`\n\n```\n<img src="b.png">\n```\n\n![c][nowhere]');
    expect(images(v)).toHaveLength(0);
    v.destroy();
    const w = make('See ![c][ref] here.\n\n[ref]: c.png');
    expect(images(w).map((i) => i.getAttribute('alt'))).toEqual(['c']);
    w.destroy();
    // A paragraph that is only one is a block widget, drawn the same way.
    const x = make('![d][ref]\n\n[ref]: d.png');
    expect(x.contentDOM.querySelector('.cm-md-block-image img')?.getAttribute('alt')).toBe('d');
    x.destroy();
  });

  it('shows the source while the caret touches the image, and only then', () => {
    const doc = 'Words ![pic](p.png) more words.';
    const from = doc.indexOf('!');
    const to = doc.indexOf(')') + 1;
    const v = make(doc);
    focusAt(v, 1);
    expect(images(v)).toHaveLength(1);
    // Either edge touches it, as for the other inline syntax.
    focusAt(v, to);
    expect(images(v)).toHaveLength(0);
    expect(shown(v)).toBe(doc);
    focusAt(v, from);
    expect(images(v)).toHaveLength(0);
    // A selection reaching into it.
    focusAt(v, 1, from + 2);
    expect(images(v)).toHaveLength(0);
    focusAt(v, doc.length);
    expect(images(v)).toHaveLength(1);
    v.destroy();
  });

  it('reveals an HTML image tag the same way', () => {
    const doc = 'Text <img src="p.png" alt="x"> end';
    const v = make(doc);
    focusAt(v, doc.indexOf('>') + 1);
    expect(images(v)).toHaveLength(0);
    expect(shown(v)).toBe(doc);
    v.destroy();
  });

  it('steps the caret over a hidden image as one piece', () => {
    const doc = 'ab ![pic](p.png) cd';
    const from = doc.indexOf('!');
    const to = doc.indexOf(')') + 1;
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(false) });
    const atomic = v.state.facet(EditorView.atomicRanges).map((f) => f(v));
    const ranges: Array<[number, number]> = [];
    for (const set of atomic) set.between(0, doc.length, (a, b) => void ranges.push([a, b]));
    expect(ranges).toContainEqual([from, to]);
    // From the text before it the caret reaches its edge, which reveals it,
    // and from there walks its source a character at a time.
    focusAt(v, from - 1);
    cursorCharRight(v);
    expect(v.state.selection.main.head).toBe(from);
    expect(images(v)).toHaveLength(0);
    cursorCharRight(v);
    expect(v.state.selection.main.head).toBe(from + 1);
    focusAt(v, to + 2);
    cursorCharLeft(v);
    cursorCharLeft(v);
    expect(v.state.selection.main.head).toBe(to);
    v.destroy();
  });

  it('on quiet entry, a first Backspace after an image reveals it and keeps the file', () => {
    for (const doc of ['x ![pic](p.png)', 'x <img src="p.png">']) {
      const v = make(doc);
      v.dispatch({ selection: { anchor: doc.length }, effects: quietReveal() });
      v.dispatch({ effects: setFocus.of(true) });
      expect(images(v)).toHaveLength(1);
      const bs = new KeyboardEvent('keydown', {
        key: 'Backspace',
        bubbles: true,
        cancelable: true,
      });
      v.contentDOM.dispatchEvent(bs);
      expect(bs.defaultPrevented).toBe(true);
      expect(v.state.doc.toString()).toBe(doc);
      expect(images(v)).toHaveLength(0);
      v.destroy();
    }
  });

  it('keeps entry carets off images and past one that opens a line', () => {
    const doc = '![pic](p.png) then text';
    const v = make(doc);
    const line = v.state.doc.line(1);
    expect(caretOffSpans(v.state, line)).toBe(doc.indexOf(' then') + 1);
    expect(visibleTextStart(v.state, line)).toBe(doc.indexOf(' then'));
    v.destroy();
  });

  it('hides the spaces that would open the line after an image', () => {
    const v = make('Before ![p](p.png)  after, [![b](b.png)](https://x.test) tail.');
    expect(shown(v)).toBe('Before after, tail.');
    v.destroy();
  });

  it('lets the blank line beside a block-edge image take over its margin', () => {
    const v = make('Intro.\n\n[![b](b.png)](https://x.test)\n\nOutro.');
    const [img] = images(v);
    expect(img.classList.contains('cm-md-image-flush-top')).toBe(true);
    expect(img.classList.contains('cm-md-image-flush-bottom')).toBe(true);
    const gaps = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')].map((l) =>
      l.style.getPropertyValue('--mdr-gap'),
    );
    expect(gaps).toHaveLength(2);
    for (const g of gaps) expect(g).toContain('calc(2 * var(--mdr-prose))');
    v.destroy();
    // At the document's edge no gap is drawn, so the image keeps its margin.
    const w = make('![b](b.png) text');
    expect(images(w)[0].classList.contains('cm-md-image-flush-top')).toBe(false);
    w.destroy();
  });

  it('finds only one-tag HTML as an image', () => {
    const state = EditorState.create({
      doc: '<img src="a>b.png" alt=\'q\'>\n\n<img src="a.png"><img src="b.png">\n\n<imgx src="a">',
      extensions: [markdown({ base: markdownLanguage })],
    });
    const found: string[] = [];
    syntaxTree(state).iterate({
      enter: (n) => {
        const s = imageSpan(state, n.node);
        if (s?.html) found.push(state.sliceDoc(s.from, s.to));
      },
    });
    expect(found).toEqual([
      '<img src="a>b.png" alt=\'q\'>',
      '<img src="a.png">',
      '<img src="b.png">',
    ]);
  });

  it('leaves an image whose source runs over two lines as source, without failing', () => {
    for (const doc of [
      'See ![a long\nalt](x.png) here.',
      'Logo <img\n  src="a.png"\n  width="20"> here',
    ]) {
      const v = make(doc);
      expect(images(v)).toHaveLength(0);
      // Off the caret it reads as its source, marks and path included.
      expect(shown(v)).toBe(doc.replace(/\n/g, ''));
      focusAt(v, doc.length);
      expect(images(v)).toHaveLength(0);
      v.destroy();
    }
  });

  it('leaves a reference image with no definition as source', () => {
    const doc = 'Text ![logo][missing] more';
    const v = make(doc);
    expect(images(v)).toHaveLength(0);
    expect(shown(v)).toBe(doc);
    v.destroy();
  });

  it('puts the entry caret just past a badge whose link runs on to the next line', () => {
    const doc = '[![b](b.png)](https://x.test\n"Title")';
    const v = make(doc);
    expect(visibleTextStart(v.state, v.state.doc.line(1))).toBe(doc.indexOf(')') + 1);
    v.destroy();
  });

  it('on quiet entry, Backspace past the hidden spaces after an image goes to the image', () => {
    const doc = 'Before ![p](p.png)  after';
    const v = make(doc);
    v.dispatch({ selection: { anchor: doc.indexOf('after') }, effects: quietReveal() });
    v.dispatch({ effects: setFocus.of(true) });
    expect(images(v)).toHaveLength(1);
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
    );
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(doc.indexOf(')') + 1);
    expect(images(v)).toHaveLength(0);
    v.destroy();
  });

  it('draws an image with an empty destination, as the page does', () => {
    const v = make('Text ![placeholder]() more');
    expect(images(v).map((i) => i.getAttribute('alt'))).toEqual(['placeholder']);
    v.destroy();
  });

  it('puts the entry caret past a badge that is a whole line, not on its hidden end', () => {
    const doc = '[![build](badge.png)](https://ci.test)';
    const v = make(doc);
    expect(visibleTextStart(v.state, v.state.doc.line(1))).toBe(doc.length);
    v.destroy();
  });

  it('Backspace past the hidden spaces after an image goes to the image, keeping the file', () => {
    const doc = 'Before ![p](p.png)  after';
    const v = make(doc);
    focusAt(v, doc.indexOf('after'));
    expect(images(v)).toHaveLength(1);
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
    );
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(doc.indexOf(')') + 1);
    expect(images(v)).toHaveLength(0);
    v.destroy();
  });

  it('looks past a review marker line for the blank line beside an image', () => {
    const marker =
      '<!-- @comment{"id":"c1","anchor":"x","text":"y","author":"A","timestamp":"2026-01-01T00:00:00Z"} -->';
    const v = make(`Intro.\n\n${marker}\n![p](p.png) text`);
    expect(images(v)[0].classList.contains('cm-md-image-flush-top')).toBe(true);
    v.destroy();
  });

  it("puts a lone image's bottom margin into the gap below its last line", () => {
    const v = make('Intro.\n\n![alt\ntext](a.png)\n\nNext.', true);
    const block = v.contentDOM.querySelector('.cm-md-block-image')!;
    expect(block.classList.contains('cm-md-image-flush-bottom')).toBe(true);
    const gaps = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')].map((l) =>
      l.style.getPropertyValue('--mdr-gap'),
    );
    expect(gaps).toHaveLength(2);
    for (const g of gaps) expect(g).toContain('calc(2 * var(--mdr-prose))');
    v.destroy();
  });

  it('a word delete past the hidden spaces after an image goes to the image, keeping the file', () => {
    const doc = 'Before ![p](p.png) after';
    const v = make(doc);
    focusAt(v, doc.indexOf('after'));
    // jsdom is not a Mac, so Mod is Ctrl.
    const key = new KeyboardEvent('keydown', { key: 'Backspace', ctrlKey: true });
    expect(runScopeHandlers(v, key, 'editor')).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(doc.indexOf(')') + 1);
    v.destroy();
  });

  it('a selection of the hidden spaces after an image shows them', () => {
    for (const doc of ['Before ![p](p.png) after', 'Before [![b](b.png)](https://x.test) after']) {
      const v = make(doc);
      const end = doc.indexOf(' after');
      v.dispatch({ effects: setFocus.of(true), selection: { anchor: end + 1, head: end } });
      // The space shows, after the image's source or the badge link's.
      expect(shown(v)).toContain(') after');
      v.destroy();
    }
  });

  it('hides a link title set out over two lines, without failing', () => {
    for (const keep of [false, true]) {
      for (const doc of [
        'See [![b](b.png)](https://x.test "Build\nstatus") here',
        'See [a](https://x.test "Build\nstatus") here',
      ]) {
        const v = make(doc, keep);
        expect(shown(v)).not.toContain('Build');
        expect(shown(v)).not.toContain('x.test');
        v.destroy();
      }
    }
  });

  it('draws the rest of the file when it opens with a lone image', () => {
    const doc = '![cover](cover.png)\n\nSee **bold** and ![d](d.png) here.';
    const v = make(doc);
    focusAt(v, doc.length);
    expect(images(v)).toHaveLength(1);
    expect(shown(v)).toContain('See bold and here.');
    v.destroy();
  });

  it('draws a long HTML image tag, as a data: URI makes one', () => {
    const data = 'A'.repeat(6000);
    const v = make(`Logo <img src="data:image/png;base64,${data}" alt="inline"> here`);
    expect(images(v).map((i) => i.getAttribute('alt'))).toEqual(['inline']);
    v.destroy();
  });

  it("draws a table cell's reference image with the document's definition", () => {
    const v = make('| Logo |\n| --- |\n| ![logo][brand] |\n\n[brand]: logo.png');
    const img = v.contentDOM.querySelector<HTMLImageElement>('.cm-md-block-table img');
    expect(img?.getAttribute('alt')).toBe('logo');
    v.destroy();
  });

  it('Shift+Backspace past the hidden spaces after an image goes to the image too', () => {
    const doc = 'Before ![p](p.png) after';
    const v = make(doc);
    focusAt(v, doc.indexOf('after'));
    const key = new KeyboardEvent('keydown', { key: 'Backspace', shiftKey: true });
    expect(runScopeHandlers(v, key, 'editor')).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(doc.indexOf(')') + 1);
    v.destroy();
  });

  it('draws the row a break leaves after an image, as no text of its own', () => {
    const rows = (doc: string) => {
      const v = make(doc);
      const n = v.contentDOM.querySelectorAll('.cm-md-empty-row').length;
      const text = v.contentDOM.textContent;
      v.destroy();
      return [n, text];
    };
    expect(rows('![a](x.png)\\\nCaption.')).toEqual([1, 'Caption.']);
    expect(rows('Text ![a](x.png)\\\nCaption.')[0]).toBe(1);
    expect(rows('![a](x.png) text  \nCaption.')[0]).toBe(0);
    expect(rows('Text  \n![a](x.png)\n\nEnd.')[0]).toBe(0);
  });

  it('draws the row a line separator before a kept break leaves', () => {
    const rows = (doc: string, keep = true) => {
      const v = make(doc, keep, softBreaks());
      const n = v.contentDOM.querySelectorAll('.cm-md-empty-row').length;
      expect(v.contentDOM.textContent).toBe(
        doc.replace(/\n-+/g, '').replace(/\n/g, keep ? '' : ' '),
      );
      v.destroy();
      return n;
    };
    expect(rows('One\u2028\ntwo\u2028\nthree\u2028')).toBe(2);
    expect(rows('Mid\u2028dle\ntwo')).toBe(0);
    expect(rows('Mid\u2028 dle\ntwo')).toBe(0);
    expect(rows('Mid\u2028\u2028dle\u2028 \u2028 end\ntwo')).toBe(0);
    expect(rows('One\u2028\u2028\ntwo')).toBe(1);
    // The underline is no line of the heading's text.
    expect(rows('One\u2028\n---\n\ntwo')).toBe(0);
    expect(rows('One\u2028\ntwo\n---')).toBe(1);
    // Joined to the next line, there is no break after it.
    expect(rows('One\u2028\ntwo', false)).toBe(0);
  });

  it('gives a quote that opens or closes with an image its curly quotes', () => {
    const v = make('> ![a](x.png)\n>\n> Text ![b](x.png)\n\nEnd.');
    const [first, , last] = v.contentDOM.querySelectorAll('.cm-line');
    expect(first.querySelector('.cm-md-quote-open + img')).toBeTruthy();
    expect(last.querySelector('.cm-md-quote-close')).toBeTruthy();
    v.destroy();
  });

  it('gives such a quote each curly quote once, when it has text there too', () => {
    const glyphs = (doc: string) => {
      const v = make(doc);
      const n = ['open', 'close'].map(
        (side) => v.contentDOM.querySelectorAll(`.cm-md-quote-${side}`).length,
      );
      v.destroy();
      return n;
    };
    expect(glyphs('> Text ![a](x.png)\n\nEnd.')).toEqual([1, 1]);
    expect(glyphs('> ![a](x.png) text\n\nEnd.')).toEqual([1, 1]);
    expect(glyphs('> ![a](x.png) text ![b](x.png)\n\nEnd.')).toEqual([1, 1]);
  });

  it('draws an image whose source runs over two lines, in a list item too', () => {
    const v = make('- one\n\n  ![a\n  b](x.png)\n\n- two\n\nEnd.');
    expect(v.contentDOM.querySelectorAll('.cm-md-block-image img')).toHaveLength(1);
    v.destroy();
  });

  it('draws an image in a list item in its line, its margin in the gap below', () => {
    const v = make('- one\n\n  ![a](x.png)\n- ![b](x.png)\n- two\n\nEnd.');
    const lines = v.contentDOM.querySelectorAll<HTMLElement>('.cm-line');
    const flush = (n: number) =>
      [...lines[n].querySelector('img.cm-md-image')!.classList].filter((c) => /flush/.test(c));
    expect(flush(2)).toEqual(['cm-md-image-flush-top', 'cm-md-image-flush-bottom']);
    expect(flush(3)).toEqual(['cm-md-image-flush-top', 'cm-md-image-flush-bottom']);
    expect(lines[3].classList).toContain('cm-md-li-image');
    for (const n of [1, 3, 4])
      expect(lines[n].getAttribute('style')).toContain('calc(2 * var(--mdr-prose))');
    v.destroy();
  });

  it('a selection that ends where an image starts leaves it drawn', () => {
    const doc = 'Intro line\n![a](a.png) text';
    const v = make(doc);
    v.dispatch({
      effects: setFocus.of(true),
      selection: { anchor: 0, head: doc.indexOf('![') },
    });
    expect(images(v)).toHaveLength(1);
    v.destroy();
  });
});
