// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { deleteCharBackward } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { renderMarkdown } from '../markdown/pipeline';
import { getVisibleTextContent } from '../lib/visible-text';
import { blockWidgets, richContext } from './blockWidgets';
import { commentLayer } from './comments';
import { searchConfig, searchExtension } from './search';
import { decodeEntity } from './inlineText';
import { readingSyntax } from './readingSyntax';
import { richMarkdown, setFocus, visibleTextStart } from './richMarkdown';

function make(doc: string, query = '') {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: readingSyntax }),
        richContext.of({ filePath: '/a.md', keepLineBreaks: true }),
        richMarkdown(),
        blockWidgets(),
        commentLayer(),
        searchExtension(),
        searchConfig.of({ query, activeIndex: -1 }),
      ],
    }),
    parent: document.body,
  });
}

const linesOf = (v: EditorView) =>
  [...v.contentDOM.querySelectorAll('.cm-line')].map(getVisibleTextContent);

/** The editor's lines, blank ones left out, with nothing revealed. */
function editing(doc: string): string[] {
  const v = make(doc);
  const lines = linesOf(v).filter(Boolean);
  v.destroy();
  return lines;
}

/** The lines the page shows: the reading view's text with its spaces
 *  collapsed as a browser collapses them. */
function reading(doc: string): string[] {
  const page = document.createElement('div');
  page.innerHTML = renderMarkdown(doc, undefined, { keepLineBreaks: true });
  for (const li of page.querySelectorAll('li')) li.append('\n');
  for (const br of page.querySelectorAll('br')) br.replaceWith('\n');
  return (page.textContent ?? '')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').replace(/^ | $/g, ''))
    .filter(Boolean);
}

describe('text the reading view draws another way', () => {
  const same = (docs: string[]) => {
    for (const doc of docs) expect(editing(doc), JSON.stringify(doc)).toEqual(reading(doc));
  };
  it('draws character references as their characters', () => {
    same([
      'R&amp;D, &lt;b&gt;, &#8212;, &#x1F600;, 5&nbsp;km, &copy;',
      '**A &amp; B** and [x &amp; y](https://example.com?a=1&amp;b=2)',
      '## Q&amp;A\n\n- one &lt; two\n\n> Q&amp;A',
      'Not one: &foo; &amp &; AT&T; \\&amp; `&amp;` &#12345678;',
    ]);
  });
  it('collapses spaces and tabs as a browser does', () => {
    same([
      'Two  spaces,   three\tand\t\ttabs \t mixed.',
      '   Set in by three\n   and its next line\n\tand a tab  ',
      '##   Wide mark  and gap  \n\n  ## Set in',
      '-   wide\n-\ttabbed\n- two  spaces\n  and   more',
      '1.   wide\n2.\ttabbed',
      '>   set in  a quote\n>    and its next line',
      '**bold ** and ** not** x  **y**  z',
      'A [ link ](https://example.com) b, [](https://example.com) c',
      '[](https://example.com) first and **a** ` b `',
    ]);
  });
  it('collapses a reference to a space with the spaces beside it', () => {
    same(['c&Tab;d', 'a &#32; b', '&#x20;&#x20;a', 'a&#32;&#32;b &#32;', '`a&#32;  b`']);
  });
  it('reads past a review marker, and into an embed or an undefined image', () => {
    same([
      'foo <!-- @comment{"id":"a","anchor":"bar"} --> bar',
      '![a  b][nope]  c',
      '![[Q&amp;A.png]]  and',
      '![a  b](x.png)',
    ]);
  });
  it("shows the space before a heading's closing hashes with them", () => {
    const v = make('## a **b** ##\n\n## Q&amp;A ##');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 3 } });
    expect(linesOf(v)[0]).toBe('a b ##');
    v.dispatch({ selection: { anchor: v.state.doc.line(3).from + 3 } });
    expect(linesOf(v)[2]).toBe('Q&A ##');
    v.destroy();
  });
  it("keeps one space after a task's box", () => {
    expect(editing('- [ ]   to  do')).toEqual([' to do']);
  });
  it('drops the space that keeps code apart from its backticks', () => {
    same([
      'Use `` ` ``, `` a`b `` and ` x ` here',
      'Use `  two  `, ` `, `  `, ` x` and `x ` here',
      'Use `a   b`, x ` y` z',
      '`` `a` `` opens and closes `` `b` ``',
    ]);
  });
  it('hides the backslash of a hard break, and no other', () => {
    same(['One\\\ntwo  \nthree\\\\\nfour\\', '- one\\\n  two']);
  });
  it('leaves code blocks, tables and revealed images alone', () => {
    const doc = '```\na  b &amp; c\n```\n\n    x  y &amp;\n';
    expect(editing(doc)).toEqual(['```', 'a  b &amp; c', '```', '    x  y &amp;']);
  });

  it('shows the source while the selection touches it', () => {
    const v = make('A  b &amp; c\\\nd');
    const at = (anchor: number, head = anchor) => {
      v.dispatch({ effects: setFocus.of(true), selection: { anchor, head } });
      return linesOf(v)[0];
    };
    expect(at(0)).toBe('A b & c');
    expect(at(2)).toBe('A  b & c');
    expect(at(3)).toBe('A  b & c');
    expect(at(5)).toBe('A b &amp; c');
    expect(at(10)).toBe('A b &amp; c');
    expect(at(12)).toBe('A b & c\\');
    expect(at(0, 14)).toBe('A  b &amp; c\\');
    v.destroy();
  });
  it('deletes only what shows', () => {
    const v = make('A &amp; b');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 7 } });
    deleteCharBackward(v);
    expect(v.state.doc.toString()).toBe('A &amp b');
    expect(linesOf(v)[0]).toBe('A &amp b');
    v.destroy();
  });
  it('finds where the visible text starts', () => {
    const start = (doc: string) => {
      const v = make(doc);
      const at = visibleTextStart(v.state, v.state.doc.line(1));
      v.destroy();
      return doc.slice(at);
    };
    expect(start('   Set in')).toBe('Set in');
    expect(start('`` `a` ``')).toBe('`a` ``');
    expect(start('&amp; b')).toBe('&amp; b');
  });
});

it('marks a reference whole where a comment or a search takes it in', () => {
  const marker =
    '<!-- @comment{"id":"a","anchor":"R&amp;D","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
  for (const [doc, query, cls, whole] of [
    ['A &amp; B', '&', 'search-highlight', '&'],
    ['R&amp;D x', 'r&d', 'search-highlight', 'R&D'],
    ['Dear <name>, a name', 'name', 'search-highlight', 'name'],
    ['Water is H<sub>2</sub>O.', 'h2o', 'search-highlight', 'H2O'],
    ['x&#32;y', 'x y', 'search-highlight', 'x y'],
    ['x &lt;b', '<b', 'search-highlight', '<b'],
    [`A ${marker}R&amp;D B`, '', 'comment-highlight', 'R&D'],
  ]) {
    const v = make(doc, query);
    const marks = [...v.contentDOM.querySelectorAll(`.${cls}`)].map(getVisibleTextContent);
    v.destroy();
    expect(marks.join(''), doc).toBe(whole);
  }
});

it('decodes only what the reading view does', () => {
  for (const text of [
    '&amp;',
    '&AMP;',
    '&foo;',
    '&#0;',
    '&#38;',
    '&#X26;',
    '&#x110000;',
    '&hellip;',
  ]) {
    const page = document.createElement('div');
    page.innerHTML = renderMarkdown(`a${text}`);
    expect(decodeEntity(text) ?? text, text).toBe(page.textContent!.trim().slice(1));
  }
});

describe('syntax the reading view takes and lezer does not', () => {
  const marked = (doc: string, cls: string) => {
    const v = make(doc);
    const out = [...v.contentDOM.querySelectorAll(`.${cls}`)].map(getVisibleTextContent);
    v.destroy();
    return out;
  };
  const read = (doc: string, tag: string) => {
    const page = document.createElement('div');
    page.innerHTML = renderMarkdown(doc);
    return [...page.querySelectorAll(tag)].map((e) => e.textContent);
  };
  it('strikes text between single tildes', () => {
    for (const doc of [
      'a ~one~ b ~~two~~ c',
      'about ~5 and ~6',
      '5~10 and 6~7',
      '~a~~ b ~~~c~~~ d',
      '~ a ~ and ~(b)~',
    ]) {
      expect(marked(doc, 'cm-md-strike'), doc).toEqual(read(doc, 'del'));
      expect(editing(doc), doc).toEqual(reading(doc));
    }
  });
  it('links an address with any host, up to where the page ends it', () => {
    for (const doc of [
      'http://localhost:3000 and http://localhost:3000/a_b/(c)), (http://localhost).',
      'https://example.com?x=1&y=2, https://example.com#top; HTTP://EXAMPLE.com/A!',
      'http://a_b.c/x http://x.a_b/ http://-a http:// xhttp://b.co 1http://c',
      'http://a.b/c&amp; http://a.b/c&d; http://a.b/x]. http://a.b/"q" **http://a.b/c**',
      '[see http://localhost here] and [http://localhost](https://example.com)',
    ])
      expect(marked(doc, 'cm-md-link'), doc).toEqual(read(doc, 'a'));
  });
  it('links text with brackets in it', () => {
    for (const doc of [
      '[[1]](https://example.com) and [see [2] b](https://example.com "T").',
      '[a [b](https://b.co) c](https://example.com)',
      '[[a] b] (https://example.com) and [[a] [b]]',
      '[a \\[b\\]](https://example.com) and [[x]](<https://e.com/a b>)',
      '[[1]](https://e.com/a_(b)) and [[2]](not a link)',
      '[[1]](http://a.b (title)), [[1]](http://a.b "a \\" b"), [[1]](), [[1]](<>)',
      '[[1]](a\\)b), [[1]](<a) and [[1]](http://a.b"t")',
      '[note: [[1]](u) and [note http://example.com?a=1 x',
      '[a [[1]](u) b](v)',
      '[see [x](not a link) here](/u) and [see [x](a) here](/u) and [![x](a)see [1]](u)',
      '[[a][b] c](u) and [[1]](a(b(c))d) [[1]](a(b [[1]]("t") [[1]](a "b" c)',
      '[http://a.b/c](http://a.b/c) and [see http://a.b/c?d](http://a.b/c) [http://a.b?c]',
    ]) {
      expect(marked(doc, 'cm-md-link'), doc).toEqual(read(doc, 'a'));
      expect(editing(doc), doc).toEqual(reading(doc));
    }
  });
  it('leaves the link to brackets inside others whose label is defined', () => {
    const doc = '[[x]](u) [[y]](u) [a [x] b](u) [[X]](http://a.b)\n\n[x]: v';
    expect(marked(doc, 'cm-md-link')).toEqual(read(doc, 'a'));
    expect(editing(doc)[0]).toBe(reading(doc)[0]);
  });
  it('hides a comment with nothing in it, and draws one with dashes in it', () => {
    expect(editing('a <!----> b')).toEqual(['a b']);
    expect(editing('a <!--> b --> c')).toEqual(['a b --> c']);
    expect(editing('a <!---> b <!-- c --> d')).toEqual(['a b <!-- c --> d']);
    expect(marked('a <!-- b -- c --> d', 'cm-md-html-comment-text')).toEqual(['<!-- b -- c -->']);
  });
});

it('reads long and unfinished source in no time', () => {
  const link = '[a [b] c](';
  const started = performance.now();
  for (const text of [
    link + '\\'.repeat(5000),
    link + '('.repeat(5000),
    link + 'u "' + '\\"'.repeat(5000),
    '['.repeat(5000),
  ])
    expect(editing(text)).toHaveLength(1);
  editing('a [x](/u)  b &#32; c\n'.repeat(1500));
  expect(performance.now() - started).toBeLessThan(5000);
}, 20_000);

it('takes a line of any other space for text', () => {
  const v = make('one\n\u00a0\n\u2028\ntwo\n\nthree');
  const blank = [...v.contentDOM.querySelectorAll('.cm-line')].map((l) =>
    l.classList.contains('cm-md-blank'),
  );
  v.destroy();
  expect(blank).toEqual([false, false, false, false, true, false]);
});
