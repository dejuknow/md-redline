// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { deleteCharBackward } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { renderMarkdown } from '../markdown/pipeline';
import { getVisibleTextContent } from '../lib/visible-text';
import { blockWidgets, richContext } from './blockWidgets';
import { extractHeadings } from './headings';
import { readingSyntax } from './readingSyntax';
import { richMarkdown, setFocus, visibleTextStart } from './richMarkdown';

function make(doc: string) {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: readingSyntax }),
        richContext.of({ filePath: '/a.md', keepLineBreaks: true }),
        richMarkdown(),
        blockWidgets(),
      ],
    }),
    parent: document.body,
  });
}

const STYLED = 'a,b,code,del,em,i,ins,kbd,mark,q,s,samp,strike,strong,sub,sup,tt,var';
/** The editor's classes for markdown's own. */
const OWN: Record<string, string> = { 'cm-md-strong': 'strong', 'cm-md-em': 'em' };

/** Rows of text and styled elements: what a page shows. */
function shows(root: HTMLElement, rows: () => string[]) {
  const styled = [...root.querySelectorAll(`${STYLED},.cm-md-strong,.cm-md-em`)]
    .map((e) => `${OWN[e.className] ?? e.tagName.toLowerCase()}:${getVisibleTextContent(e)}`)
    .filter((t) => !t.endsWith(':'));
  return { rows: rows(), styled: styled.sort() };
}

const tidy = (rows: string[]) =>
  rows.map((l) => l.replace(/[ \t]+/g, ' ').replace(/^ | $/g, '')).join('\n');

function editing(doc: string) {
  const v = make(doc);
  const out = shows(v.contentDOM, () =>
    [...v.contentDOM.querySelectorAll('.cm-line')].map((l) => {
      for (const br of l.querySelectorAll('span > br')) br.replaceWith('\n');
      return getVisibleTextContent(l).replace(/\u200b/g, '');
    }),
  );
  v.destroy();
  return { ...out, rows: tidy(out.rows.join('\n').split('\n')) };
}

function reading(doc: string) {
  const page = document.createElement('div');
  page.innerHTML = renderMarkdown(doc, undefined, { keepLineBreaks: true });
  const out = shows(page, () => []);
  for (const br of page.querySelectorAll('br')) {
    if (br.nextSibling?.textContent?.startsWith('\n'))
      br.nextSibling.nodeValue = br.nextSibling.nodeValue!.slice(1);
    br.replaceWith('\n');
  }
  return { ...out, rows: tidy(page.textContent!.replace(/^\n|\n$/g, '').split('\n')) };
}

const same = (docs: string[]) => {
  for (const doc of docs) expect(editing(doc), JSON.stringify(doc)).toEqual(reading(doc));
};

describe('HTML in a line of text', () => {
  it('draws the elements the page has', () => {
    same([
      'Press <kbd>Ctrl</kbd> + <kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <b>bold</b>, <i>it</i>.',
      'An <a href="https://example.com">link</a>, <a name="x"></a> an anchor, <ins>new</ins> <del>old</del>',
      '<em>a **b** c</em>, **<i>d</i>**, <span style="color: red">plain</span> and <u>under</u>',
      '# A <sup>new</sup> one',
      '- item <mark>marked</mark>\n- <b>first</b> word',
      '> in <code>a quote</code>',
      'A <B>loud</B> tag',
    ]);
  });
  it('ends each of two crossing elements at its own tag', () => {
    const v = make('<b>one <i>two</b> three</i> four');
    const text = (tag: string) =>
      [...v.contentDOM.querySelectorAll(tag)].map(getVisibleTextContent).join('');
    expect([text('b'), text('i')]).toEqual(['one two', 'two three']);
    v.destroy();
  });
  it('shows nothing for a tag the page has no element for', () => {
    same([
      'Dear <name>, your <order id> has shipped to <city/>.',
      'Use the <Foo> and </Bar> tags, or <x-y>both</x-y>',
      'a <name> b  <other>  c<name>',
      '- item <name>\n- <first> one',
    ]);
  });
  it('leaves a bracket that opens no tag as text', () => {
    same([
      'if x < y and z > w then < b>, </ b> or <order_id>  or <1a>',
      'an \\<name> and <a b="c>d">e</a>',
    ]);
  });
  it('leaves code and addresses in angle brackets to their own rules', () => {
    // (The editor's own links and code are not `<a>` and `<code>`, so only the
    // text compares.)
    for (const doc of [
      'write <https://example.com/a> or <me@example.com> or a < b & c > d',
      'the `<name>` tag',
      'left <name\u00a0> right <a href=https://a.b>link</a>',
    ])
      expect(editing(doc).rows).toBe(reading(doc).rows);
  });
  it('ends an element where the one it is in ends', () => {
    same([
      'a <kbd>b <sub>c</kbd> d</sub> e',
      '<b>x<sub>y</b>z</sub>',
      '<sub>x <name>y</sub>z</name>',
    ]);
  });
  it('breaks the row at a break', () => {
    same([
      'one<br>two <br/> three<br />four',
      'one<br>',
      'one<br>\ntwo',
      'one<br>\ntwo<br>\n\nthree',
      '- one<br>two\n- three',
    ]);
    // (The last row is the heading's underline, which the editor hides.)
    expect(editing('one<br>\ntwo\n===').rows).toBe('one\n\ntwo\n');
  });
  it('reads every name as the page does, or leaves the source', () => {
    const names =
      'abbr acronym audio bdi bdo big canvas cite data dfn font label map meter nobr output progress ' +
      'q s samp slot small span strike time tt u var wbr foo x-y title table li div p h1 button select ' +
      'svg math option textarea script style ruby input image';
    for (const tag of names.split(' ')) {
      const doc = `x <${tag}>y</${tag}> z`;
      const v = make(doc);
      // Null for an element of a block, which is drawn whole (htmlIslands.ts).
      const line = v.contentDOM.querySelector('.cm-line');
      const text = line ? getVisibleTextContent(line) : doc;
      v.destroy();
      if (text !== doc) expect(editing(doc), tag).toEqual(reading(doc));
    }
  });
  it('leaves an element that is not closed, or that runs over lines it cannot, as source', () => {
    for (const doc of [
      'a <b>open',
      'H<sub>2 and more',
      'a <kbd\nclass="x">b</kbd> c',
      'a <? x\ny ?> b',
      'a <!DOC\nx> b',
      '<q>one\ntwo</q>',
      // What the page and markdown end in different places.
      'left <?pi> visible ?> right',
      'a <? php ?> b <!DOCTYPE x> c <name>',
      'a <![CDATA[ <br> ]]> b<br>c',
      'x <!sub<br>y',
      // Too deep to draw one inside the other.
      `x ${'<b>'.repeat(60)}word${'</b>'.repeat(60)}`,
      `x ${'<name>'.repeat(60)}${'</other>'.repeat(60)}`,
    ])
      expect(editing(doc).rows).toBe(doc);
  });

  it('shows the tags while the selection touches the element', () => {
    const v = make('A <b>bold</b> and <name> end');
    const at = (anchor: number) => {
      v.dispatch({ effects: setFocus.of(true), selection: { anchor } });
      return getVisibleTextContent(v.contentDOM.querySelector('.cm-line')!);
    };
    expect(at(0)).toBe('A bold and end');
    expect(at(7)).toBe('A <b>bold</b> and end');
    expect(at(13)).toBe('A <b>bold</b> and end');
    expect(at(20)).toBe('A bold and <name> end');
    v.destroy();
  });
  it('deletes only what shows', () => {
    const v = make('A <name> b');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 8 } });
    deleteCharBackward(v);
    expect(v.state.doc.toString()).toBe('A <name b');
    expect(getVisibleTextContent(v.contentDOM)).toBe('A <name b');
    v.destroy();
  });
  it('finds where the visible text starts, and keeps tags out of the outline', () => {
    const v = make('<kbd>Esc</kbd> closes\n\n## The <kbd>Esc</kbd> key');
    expect(visibleTextStart(v.state, v.state.doc.line(1))).toBe(5);
    expect(extractHeadings(v.state)[0].text).toBe('The Esc key');
    v.destroy();
  });
});
