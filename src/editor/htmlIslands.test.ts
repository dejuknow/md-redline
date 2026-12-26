// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { setFocus } from './focus';
import { captureDetails, restoreDetails } from '../lib/details-state';
import { drawsNothing, htmlIslands, islandSource, sourceAt } from './htmlIslands';
import { richMarkdown } from './richMarkdown';
import { searchConfig, searchExtension, searchField } from './search';

function make(doc: string, more: Extension = []) {
  const v = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage }), blockWidgets(), richMarkdown(), more],
    }),
    parent: document.body,
  });
  v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.length } });
  return v;
}
const islands = (doc: string) => {
  const s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  const tree = ensureSyntaxTree(s, s.doc.length, 5000)!;
  return htmlIslands(s, tree).map((i) => islandSource(s, i));
};
const drawn = (v: EditorView) => [...v.contentDOM.querySelectorAll('.cm-md-block-html')];
const gap = (v: EditorView, line: number) =>
  v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[line].style.getPropertyValue('--mdr-gap');

describe('runs of raw HTML', () => {
  it('go from the tag that opens to the one that closes, over the markdown between', () => {
    expect(islands('a\n\n<details>\n<summary>S</summary>\n\n- x\n\n</details>\n\nb')).toEqual([
      '<details>\n<summary>S</summary>\n\n- x\n\n</details>',
    ]);
    expect(islands('<div>\n\n<div>\n\na\n\n</div>\n\n</div>\n\n<p>b</p>')).toEqual([
      '<div>\n\n<div>\n\na\n\n</div>\n\n</div>',
      '<p>b</p>',
    ]);
    // A paragraph with an element of a block in it, or nothing but tags.
    expect(islands('x <h3>y</h3>\n\n<a href="/"><img src="a.png"></a>\n\nx <b>y</b>')).toEqual([
      'x <h3>y</h3>',
      '<a href="/"><img src="a.png"></a>',
    ]);
  });
  it('end where HTML ends an element by itself', () => {
    expect(islands('<ul>\n<li>a\n<li>b\n</ul>\n\n<p>c\n\n<hr>\n\nd')).toEqual([
      '<ul>\n<li>a\n<li>b\n</ul>',
      '<p>c',
      '<hr>',
    ]);
  });
  it('go on past placeholders that nothing closes', () => {
    expect(islands(`${'<name>\n\n'.repeat(30)}<div>\n\na\n\n</div>`)).toEqual([
      '<div>\n\na\n\n</div>',
    ]);
  });
  it('read no tag in code, a comment or a script', () => {
    expect(
      islands(
        '<div>\n\n`</div>`\n\n```\n</div>\n```\n\n<!-- </div> -->\n\n<script>\n"</div>"\n</script>\n\nx\n\n</div>\n\ny',
      ),
    ).toHaveLength(1);
  });
  it('are source when nothing closes them, and with a review comment, a diagram or a footnote', () => {
    for (const doc of [
      '<div>\n\na',
      '<div>\n\n<!-- @comment{"id":"c","anchor":"a","text":"t"} -->a\n\n</div>',
      '<div>\n\n```mermaid\ngraph TD\n```\n\n</div>',
      '<div>\n\na[^1]\n\n</div>\n\n[^1]: n',
      '> <div>a</div>',
      '- <div>a</div>',
    ])
      expect(islands(doc)).toEqual([]);
  });
  it('lose the indent of the list item they are in', () => {
    expect(islands('1. a\n\n   <div>\n\n   ```\n     b\n   ```\n\n   </div>')).toEqual([
      '<div>\n\n```\n  b\n```\n\n</div>',
    ]);
  });
});

describe('raw HTML in edit mode', () => {
  it('is drawn by the reading view, and is source while the caret is in it', () => {
    const doc =
      'a\n\n<details>\n<summary>S</summary>\n\n**b** [c][r]\n\n</details>\n\n[r]: https://x.test/u\n\nend';
    const v = make(doc);
    expect(drawn(v)).toHaveLength(1);
    expect(drawn(v)[0].querySelector('details > summary')!.textContent).toBe('S');
    expect(drawn(v)[0].querySelector('strong')!.textContent).toBe('b');
    expect(drawn(v)[0].querySelector('a')!.getAttribute('href')).toBe('https://x.test/u');
    v.dispatch({ selection: { anchor: doc.indexOf('<summary>') } });
    expect(drawn(v)).toHaveLength(0);
    expect(v.contentDOM.textContent).toContain('<summary>');
    v.dispatch({ selection: { anchor: 0 } });
    expect(drawn(v)).toHaveLength(1);
    expect(v.state.doc.toString()).toBe(doc);
    v.destroy();
  });
  it('resolves a reference in any case, and by the first of two definitions', () => {
    const v = make(
      '<div>\n\n[one][A  b] [c]\n\n</div>\n\n[a B]: https://x.test/1\n[a b]: https://x.test/2\n[C]: https://x.test/3\n\nend',
    );
    const links = [...drawn(v)[0].querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://x.test/1', 'https://x.test/3']);
    v.destroy();
  });
  it('is sanitized', () => {
    const v = make('<div onclick="x()">a<img src="x" onerror="x()"></div>\n\nend');
    expect(drawn(v)[0].innerHTML).not.toMatch(/onclick|onerror/);
    v.destroy();
  });
  it('leaves the margins at its edges to the lines beside it', () => {
    const v = make('a\n\n<div><h3>b</h3></div>\n\n- c\n\n<h3>d</h3>\n\n### e\n\nend');
    expect(gap(v, 1)).toContain('var(--mdr-space-h3-top)');
    expect(drawn(v)[0].querySelector('h3')!.style.marginTop).toBe('0px');
    // The plugin's `h3 + *` rule.
    const e = [...v.contentDOM.querySelectorAll('.cm-line')].find((l) => /e/.test(l.textContent!));
    expect(e!.classList).toContain('cm-md-h-flush');
    v.destroy();
  });
  it('hides what the page draws nothing for, until the caret is in it', () => {
    const doc = '## a\n\n<a id="x"></a>\n\n### b\n\n<script>\nx\n</script>\n\nend';
    const v = make(doc);
    expect(v.contentDOM.textContent).not.toMatch(/id=|script/);
    // An empty paragraph of its own parts the two headings on the page.
    expect(v.contentDOM.querySelector('.cm-md-h3')!.classList).not.toContain('cm-md-h-flush');
    v.dispatch({ selection: { anchor: doc.indexOf('<a') } });
    expect(v.contentDOM.textContent).toContain('<a id="x"></a>');
    v.destroy();
    const shown = { renderHtmlComments: true, hiddenCommentPrefixes: ['off'] };
    for (const html of [
      '<a name="x"></a>',
      '<video src="x"></video>',
      '<div></div>',
      '<p><!-- off --></p>',
    ])
      expect(drawsNothing(html, shown)).toBe(true);
    // The sanitizer drops a style's tags, not its text.
    for (const html of [
      '<h2></h2>',
      '<br>',
      '<div>x</div>',
      '<img src="x">',
      '<p><!-- x --></p>',
      '<style>\nb{}\n</style>',
    ])
      expect(drawsNothing(html, shown)).toBe(false);
    expect(drawsNothing('<p><!-- x --></p>', { ...shown, renderHtmlComments: false })).toBe(true);
  });
  it('hides an anchor in a nested list item', () => {
    const v = make('- a\n  - b\n\n    <a id="x"></a>\n\nend');
    expect(v.contentDOM.querySelector('.cm-md-hidden-line')).not.toBeNull();
    v.destroy();
  });
  it('takes over the margin of an image right against it while it is drawn', () => {
    const doc = 'a ![i](a.png)\n<div>x</div>\n\n<div>\n\ny\n\n<pre>z</pre></div>\n\nend';
    const v = make(doc);
    const image = () => v.contentDOM.querySelector('img.cm-md-image')!.classList;
    expect(image()).toContain('cm-md-image-flush-bottom');
    v.dispatch({ selection: { anchor: doc.indexOf('<div>') + 2 } });
    expect(image()).not.toContain('cm-md-image-flush-bottom');
    v.destroy();
  });

  it('keeps a definition the document has first over one inside it', () => {
    const v = make(
      '[r]: https://a.test/outer\n\n<div>\n\n[r]: https://a.test/inner\n\n[Link][r]\n\n</div>\n\nEnd.',
    );
    const [island] = drawn(v);
    expect(island.querySelector('a')?.getAttribute('href')).toBe('https://a.test/outer');
    // Its blocks are still counted from where its own source starts.
    const text = [...island.querySelectorAll('p')].find((p) => p.textContent === 'Link')!;
    expect(text.dataset.srcStart).toBe(String('<div>\n\n[r]: https://a.test/inner\n\n'.length));
    v.destroy();
  });

  it('stays source where a comment beside it is on its text', () => {
    const marker = '<!-- @comment{"id":"c","anchor":"Needle","text":"t","author":"User"} -->';
    const v = make(`${marker}\n<div>Needle</div>\n\n<div>Other</div>\n\nEnd.`, commentLayer());
    expect(drawn(v).map((d) => d.textContent)).toEqual(['Other']);
    expect(v.contentDOM.querySelector('mark')?.textContent).toBe('Needle');
    v.destroy();
  });

  it('finds the clicked words in the source, not in an attribute or an earlier copy', () => {
    const at = (source: string, text: string, offset: number, nth = 0) => {
      const v = make(`${source}\n\nEnd.`);
      const [dom] = drawn(v) as HTMLElement[];
      const texts = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
      let node = texts.nextNode();
      for (; node; node = texts.nextNode())
        if ((node as Text).data.includes(text) && nth-- === 0) break;
      const pos = sourceAt(dom, source, node!, (node as Text).data.indexOf(text) + offset);
      v.destroy();
      return `${source.slice(0, pos)}|${source.slice(pos)}`;
    };
    expect(at('<p title="needle">needle</p>', 'needle', 2)).toBe('<p title="needle">ne|edle</p>');
    expect(at('<div>a <b>word</b> and <i>word</i></div>', 'word', 1, 1)).toBe(
      '<div>a <b>word</b> and <i>w|ord</i></div>',
    );
    expect(at('<div>\n\n[a](https://x.test/docs) docs\n\n</div>', 'docs', 0)).toBe(
      '<div>\n\n[a](https://x.test/docs) |docs\n\n</div>',
    );
    // Text written another way: the word alone.
    expect(at('<div>one &amp; two</div>', 'two', 1)).toBe('<div>one &amp; t|wo</div>');
  });

  it('draws a `<details>` as the reader left it in the other view', () => {
    const page = document.createElement('div');
    page.innerHTML =
      '<details open><summary>More</summary><p>One</p></details><details><summary>More</summary><p>Two</p></details>';
    captureDetails(page);
    // Those of another file are others.
    const other = document.createElement('div');
    other.innerHTML = page.innerHTML.replace(' open', '');
    restoreDetails(other, '/b.md');
    expect(other.querySelector('details')!.open).toBe(false);
    const v = make(
      '<details>\n<summary>More</summary>\n\nOne\n\n</details>\n\nMid.\n\n<details>\n<summary>More</summary>\n\nTwo\n\n</details>\n\nEnd.',
    );
    const open = () => [...v.contentDOM.querySelectorAll('details')].map((d) => d.open);
    expect(open()).toEqual([true, false]);
    // An open one ends in its text, whose margin is the gap below it.
    expect(gap(v, 0)).toContain('--mdr-space-text');
    // Editing its text does not close it.
    const at = v.state.doc.toString().indexOf('One') + 3;
    v.dispatch({ selection: { anchor: at } });
    v.dispatch({ changes: { from: at, insert: ' more' }, selection: { anchor: at + 5 } });
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    expect(open()).toEqual([true, false]);
    v.destroy();
    for (const d of page.querySelectorAll('details')) d.open = !d.open;
    restoreDetails(page);
    expect([...page.querySelectorAll('details')].map((d) => d.open)).toEqual([true, false]);
  });

  it('is searched by the text the page has', () => {
    const v = make('<div title="Alpha">Alpha<strong>Beta</strong></div>\n\nEnd.', [
      searchExtension(),
      searchConfig.of({ query: 'AlphaBeta', activeIndex: -1 }),
    ]);
    const { matches } = v.state.field(searchField);
    expect(matches.map((m) => v.state.sliceDoc(m.from, m.to))).toEqual(['Alpha<strong>Beta']);
    v.destroy();
  });
});
