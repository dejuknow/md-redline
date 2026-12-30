// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { extractHeadings } from './headings';
import { assignHeadingIds, uniqueSlugs } from '../lib/heading-slugs';
import { renderMarkdown } from '../markdown/pipeline';

function state(doc: string) {
  const s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  // A state is created with as much of the tree as 20 ms and 3000 characters
  // allow. The parse goes on outside it, and the next state takes the result.
  while (!ensureSyntaxTree(s, s.doc.length, 1000));
  return s.update({}).state;
}

describe('extractHeadings', () => {
  it('returns text, level, pos and slug ids that match uniqueSlugs', () => {
    const h = extractHeadings(state('# Intro\n\ntext\n\n## Intro\n\nSetext\n======\n'));
    expect(h.map((x) => x.text)).toEqual(['Intro', 'Intro', 'Setext']);
    expect(h.map((x) => x.level)).toEqual([1, 2, 1]);
    expect(h.map((x) => x.id)).toEqual(uniqueSlugs(['Intro', 'Intro', 'Setext']));
    expect(h[1].pos).toBe('# Intro\n\ntext\n\n'.length);
  });
  it('reads the whole document, past what a new editor parses at first', () => {
    const h = extractHeadings(state(`# First\n\n${'Some words.\n\n'.repeat(1000)}## Last\n`));
    expect(h.map((x) => x.text)).toEqual(['First', 'Last']);
  });
  it('strips inline formatting from the text', () => {
    const h = extractHeadings(state('## **Bold** and `code` ##'));
    expect(h[0].text).toBe('Bold and code');
  });
  it('leaves comment markers out of the text, as the rendered view does', () => {
    const marker = '<!-- @comment{"id":"c1","anchor":"Title","text":"x"} -->';
    const h = extractHeadings(state(`# ${marker}Title\n\n## Sub ${marker}two\n`));
    expect(h.map((x) => x.text)).toEqual(['Title', 'Sub two']);
    expect(h[0].id).toBe(uniqueSlugs(['Title'])[0]);
  });
});

it('reads a character reference as its character, as the rendered heading does', () => {
  const h = extractHeadings(state('## Q&amp;A &lt;*b*&gt; `&amp;` &foo;\n'));
  expect(h[0].text).toBe('Q&A <b> &amp; &foo;');
  const [atx, setext] = extractHeadings(state('## Ship&#10;Notes\n\nTwo\nlines\n---\n'));
  expect([atx.id, setext.id]).toEqual(uniqueSlugs(['Ship\nNotes', 'Two\nlines']));
});

describe('heading text with links', () => {
  it('keeps the brackets of a reference with no definition, as the reading view does', () => {
    const h = extractHeadings(state('## See [Bridge]\n'));
    expect(h[0].text).toBe('See [Bridge]');
  });
  it("leaves out a link's whole tail and an image, as the rendered heading's text does", () => {
    const h = extractHeadings(
      state('## A [b](/u "T") [c][ref] [d][] [![e](/i.png "I")](/x) f\n\n[ref]: /r\n[d]: /d\n'),
    );
    expect(h[0].text).toBe('A b c d  f');
  });
  it("keeps an autolink's address, which is its text", () => {
    expect(extractHeadings(state('## See <https://x.test/a>\n'))[0].text).toBe(
      'See https://x.test/a',
    );
  });
});

/** The id, text and level of each heading of the reading view's page. */
function onPage(doc: string) {
  const container = document.createElement('div');
  container.innerHTML = renderMarkdown(doc) as string;
  assignHeadingIds(container);
  return [...container.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((el) => [
    el.id,
    el.textContent?.trim(),
    Number(el.tagName[1]),
  ]);
}

describe('headings the reading view lists', () => {
  it('leaves out frontmatter, whose closing fence underlines its last line to the parser', () => {
    for (const fence of ['---', '+++'])
      expect(
        extractHeadings(state(`${fence}\ntitle: x\n${fence}\n\n# Title\n`)).map((h) => h.text),
      ).toEqual(['Title']);
    // Not closed, it is a rule and an underlined heading.
    expect(extractHeadings(state('text\n\nkey: x\n---\n'))[0].text).toBe('key: x');
  });

  it('takes in headings written as HTML, with the ids the reading view gives them', () => {
    const doc = [
      '# One',
      '<h2 align="center">A &amp; <b>B</b> <!-- <h3>no</h3> --> <img alt="k" src="x.png"></h2>',
      '<h3>\n\nHello *there*, [x](y)\n\n</h3>',
      '<details>\n<summary><h4>Sum</h4></summary>\n\n## Inside\n\n</details>',
      'text <h4>mid *way*</h4> more',
      '- <h3>in item</h3>',
      '> <h3>quoted\n> two</h3>',
      '> Quoted *in*\n> two lines\n> ===',
      '| a |\n|-|\n| <h5>*Cost* &amp; a \\| b</h5> |',
      '- [ ] <h5>a **task**</h5>',
      '## The snake\\_case rule\\!',
      '```html\n<h2>code</h2>\n```',
      '<!-- <h2>gone</h2> -->',
      '<h2>One</h2>',
    ].join('\n\n');
    const headings = extractHeadings(state(doc));
    expect(headings.map((h) => [h.id, h.text, h.level])).toEqual(onPage(doc));
    expect(headings).toHaveLength(13);
    expect(doc.slice(headings[1].pos)).toMatch(/^<h2 align/);
  });

  it('ends one whose tag nothing closes where the page does', () => {
    for (const doc of [
      '<h2>Open\n\nand *on*\n\n## Next\n\nText.',
      '<h2>One\n<h2>Two</h2>',
      '<div>\n<h3>In a box\n</div>\n\nText.',
      '- <h3>In an item\n- two',
      'Text.\n\n<h2>Last\n\nwords',
    ])
      expect(
        extractHeadings(state(doc)).map((h) => [h.id, h.text.replace(/\s+/g, ' ')]),
        doc,
      ).toEqual(onPage(doc).map(([id, text]) => [id, String(text).replace(/\s+/g, ' ')]));
  });

  it('knows frontmatter of any length', () => {
    const keys = Array.from({ length: 300 }, (_, i) => `key${i}: x`).join('\n');
    expect(extractHeadings(state(`---\n${keys}\n---\n\n# Title`)).map((h) => h.text)).toEqual([
      'Title',
    ]);
  });
});
