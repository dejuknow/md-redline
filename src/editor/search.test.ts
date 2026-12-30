// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { findMatches, searchConfig, searchExtension, searchField } from './search';
import { markerRanges } from './comments';
import { labelOfMatch } from './searchMarks';
import { renderMarkdown } from '../markdown/pipeline';
import { highlightSearchMatches, SEARCH_MARK } from '../lib/search-highlight';
import { parseComments } from '../lib/comment-parser';

const DOC = `# Login\n\nThe login form. LOGIN again.\n\n<!-- @comment{"id":"c","anchor":"form","text":"login is wrong here","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->form text`;

describe('findMatches', () => {
  it('is case-insensitive and skips marker bodies', () => {
    const m = findMatches(DOC, 'login', markerRanges(DOC));
    expect(m).toHaveLength(3);
  });
  it('returns nothing for an empty query', () => {
    expect(findMatches(DOC, '', [])).toEqual([]);
  });
  it('agrees with the rendered view count', () => {
    for (const q of ['login', 'form', 'text']) {
      const div = document.createElement('div');
      div.innerHTML = renderMarkdown(parseComments(DOC).cleanMarkdown);
      const rendered = highlightSearchMatches(div, q, -1);
      expect(findMatches(DOC, q, markerRanges(DOC))).toHaveLength(rendered);
    }
  });
  it('counts a match inside a marker in a code block, which both views show', () => {
    const marker =
      '<!-- @comment{"id":"c","anchor":"x","text":"login","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const doc = '```md\n' + marker + 'x\n```\n\nlogin ' + marker + 'x';
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown(parseComments(doc).cleanMarkdown);
    const rendered = highlightSearchMatches(div, 'login', -1);
    expect(rendered).toBe(2);
    expect(findMatches(doc, 'login', markerRanges(doc))).toHaveLength(rendered);
  });
  it('reports the real offset past a casefold-expanding character', () => {
    const text = 'İstanbul market';
    const m = findMatches(text, 'market', []);
    expect(m).toHaveLength(1);
    expect(m[0].from).toBe(9);
    expect(text.slice(m[0].from, m[0].to)).toBe('market');
  });
  it('drops a match that starts in visible text but runs into a marker', () => {
    const marker = '<!-- @comment{"id":"1"} -->';
    const text = 'x' + marker + 'y';
    expect(findMatches(text, 'x<!--', markerRanges(text))).toEqual([]);
  });
  it('marks the same words on the page past such a character', () => {
    const div = document.createElement('div');
    div.innerHTML = 'İ x and <mark class="search-highlight">own</mark>';
    expect(highlightSearchMatches(div, 'x', 0, false)).toBe(1);
    expect(div.querySelector(`mark[${SEARCH_MARK}]`)?.textContent).toBe('x');
    expect(div.querySelectorAll(`mark[${SEARCH_MARK}]`)).toHaveLength(1);
  });
  it('advances by the real match length, not the case-folded length', () => {
    const text = 'İİ';
    const m = findMatches(text, 'İ', []);
    expect(m).toMatchObject([
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ]);
  });
  it('matches a character reference as its character, and covers its source', () => {
    const text = 'R&amp;D &lt;b&gt; amp R&D';
    const entities = [
      { from: 1, to: 6, text: '&' },
      { from: 8, to: 12, text: '<' },
      { from: 13, to: 17, text: '>' },
    ];
    const hits = (q: string) =>
      findMatches(text, q, [], entities).map((m) => text.slice(m.from, m.to));
    expect(hits('R&D')).toEqual(['R&amp;D', 'R&D']);
    expect(hits('&')).toEqual(['&amp;', '&']);
    expect(hits('amp')).toEqual(['amp']);
    expect(hits('D <b> a')).toEqual(['D &lt;b&gt; a']);
    expect(hits('b')).toEqual(['b']);
  });
  it('reads the text as it is drawn, and the hidden source as well', () => {
    const doc =
      'A **cat**nap in [the cat](https://cat.example) `cat` <!-- @comment{"id":"1"} -->cat';
    const at = (s: string, n = 0) => {
      const from = doc.indexOf(s, n);
      return { from, to: from + s.length, text: '' };
    };
    const close = at('](https://cat.example)');
    const syntax = [at('**'), at('**', 5), at('[the'), close, at('`'), at('`', at('`').to)];
    syntax[2].to = syntax[2].from + 1;
    const hits = (q: string) =>
      findMatches(doc, q, [at('<!-- @comment{"id":"1"} -->')], [], syntax).map((m) => [
        doc.slice(m.from, m.to),
        m.shown,
      ]);
    expect(hits('catnap')).toEqual([['cat**nap', true]]);
    expect(hits('cat')).toEqual([
      ['cat', true],
      ['cat', true],
      ['cat', false],
      ['cat', true],
      ['cat', true],
    ]);
    expect(hits('**')).toEqual([
      ['**', false],
      ['**', false],
    ]);
    // Over a comment's marker, which neither view shows.
    expect(hits('cat cat cat')).toEqual([[doc.slice(doc.indexOf('cat]')), true]]);
    expect(hits('comment')).toEqual([]);
  });
});

describe('searchField', () => {
  const shown = (doc: string, query: string) => {
    const state = EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage }),
        searchConfig.of({ query, activeIndex: 0 }),
        searchExtension(),
      ],
    });
    return state.field(searchField).matches.map((m) => m.shown);
  };
  it('counts as shown what the page draws of a table or HTML, and no more', () => {
    // Not a cell's padding.
    expect(shown('| the plan | plan two |\n| - | - |\n| a | plan |', 'plan ')).toEqual([true]);
    expect(shown('| a &amp; b |\n| - |\n| c |', 'a & b')).toEqual([true]);
    expect(shown('<div>\n<style>.plan{}</style>\nplan plan</div>', 'plan')).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      shown('<div>\n<!-- plan -->\nplan &amp; <b title="plan">plan</b></div>', 'plan'),
    ).toEqual([true, true, true]);
    expect(shown('<div>\n\n- a-b\n\n---\n\n</div>', '-')).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(shown('| a <b title="plan">plan</b> |\n| - |\n| c |', 'plan')).toEqual([false, true]);
    expect(shown('Some `two\nthree` here', 'two three')).toEqual([true]);
    expect(shown('> Some `two\n> three` here', 'two three')).toEqual([true]);
    // A diagram's labels are not marked.
    expect(shown('```mermaid\ngraph LR; plan\n```', 'plan')).toEqual([false]);
    expect(shown('```js\nplan\n```', 'plan')).toEqual([true]);
  });
});

describe('footnotes', () => {
  const found = (query: string) => {
    const doc = 'Claim one[^a] and two[^b].\n\n[^a]: First note.\n\n[^b]: Second\n';
    const state = EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage }),
        searchConfig.of({ query, activeIndex: 0 }),
        searchExtension(),
      ],
    });
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown(doc);
    const { matches } = state.field(searchField);
    const shown = matches.filter((m) => m.shown);
    expect(shown, query).toHaveLength(highlightSearchMatches(div, query, -1));
    return matches.map((m) => doc.slice(m.from, m.to));
  };
  it('are no part of the words around them, as in the reading view', () => {
    expect(found('one and two')).toEqual(['one[^a] and two']);
    expect(found('two.')).toEqual(['two[^b].']);
    expect(found('First')).toEqual(['First']);
    expect(found('Second')).toEqual(['Second']);
    expect(found(': First')).toEqual([': First']);
  });
});

describe('labelOfMatch', () => {
  const nth = (source: string, words: string, n = 0) => {
    let from = source.indexOf(words);
    for (; n > 0; n--) from = source.indexOf(words, from + 1);
    return [from, from + words.length] as const;
  };
  const at = (labels: string[], source: string, words: string, n = 0) => {
    const found = labelOfMatch(labels, source, ...nth(source, words, n));
    return found && [labels[found.label], found.at];
  };
  it('finds the label, whatever order they are drawn in', () => {
    const source = 'graph TD\n  plan[Do the plan] --> ship[Ship the plan]';
    const labels = ['Ship the plan', 'Do the plan'];
    expect(at(labels, source, 'plan', 1)).toEqual(['Do the plan', 7]);
    expect(at(labels, source, 'plan', 2)).toEqual(['Ship the plan', 9]);
  });
  it('finds none for an id, a keyword or a comment', () => {
    const source = 'graph TD\n  %% Plan\n  plan[Do the plan] --> plan2[Plan]';
    expect(at(['Do the plan', 'Plan'], source, 'plan')).toBeNull();
    expect(at(['Do the plan', 'plan'], source, 'plan2')).toBeNull();
    expect(at(['Do the plan', 'plan'], source, 'plan', 2)).toBeNull();
    expect(at(['Do the plan', 'Plan'], source, 'graph')).toBeNull();
    expect(at(['Do the plan', 'Plan'], source, 'Plan')).toBeNull();
    expect(at(['Do the plan', 'Plan'], source, 'Plan', 1)).toEqual(['Plan', 0]);
  });
  it('reads a wrapped label, one broken by a tag, and one with a comment in it', () => {
    const marker = '<!-- @comment{"id":"1","anchor":"x","text":"soil"} -->';
    const source = `A[Prepare the soil<br/>well] --> B[Plant ${marker}apple trees]`;
    const labels = ['Prepare thesoilwell', 'Plant apple trees'];
    expect(at(labels, source, 'soil')).toEqual(['Prepare thesoilwell', 11]);
    expect(at(labels, source, 'well')).toEqual(['Prepare thesoilwell', 15]);
    expect(at(labels, source, 'apple')).toEqual(['Plant apple trees', 6]);
  });
  it('tells labels that read the same apart by their order', () => {
    const labels = ['Go', 'Go on', 'Go'];
    const found = (source: string, n: number) =>
      labelOfMatch(labels, source, ...nth(source, 'Go', n))?.label;
    const plain = 'A[Go] --> B[Go]\nB --> C[Go on]';
    expect([0, 1, 2].map((n) => found(plain, n))).toEqual([0, 2, 1]);
    // Not by the ids that read so too, which no label shows.
    const ids = 'Go[Go] -->|Go| B\nA -->|on| Go';
    expect([0, 1, 2, 3].map((n) => found(ids, n))).toEqual([undefined, 0, 2, undefined]);
  });
  it('finds one written in the line it is on', () => {
    const source = 'A -- Ready --> B\nReady[Waiting]\nB == Ready ==> D';
    const found = (text: string, n: number, labels: string[]) =>
      labelOfMatch(labels, text, ...nth(text, 'Ready', n))?.label;
    expect([0, 1, 2].map((n) => found(source, n, ['Ready', 'Ready', 'Waiting']))).toEqual([
      0,
      undefined,
      1,
    ]);
    const more = `${source}\nC[Ready]`;
    const labels = ['Ready', 'Ready', 'Waiting', 'Ready'];
    expect([0, 1, 2, 3].map((n) => found(more, n, labels))).toEqual([0, undefined, 1, 3]);
    // A node between two lines is not on one.
    expect(found('A --- Ready --- B', 0, ['A', 'Ready', 'B'])).toBe(1);
    // An id alone, where the label is spelled another way in the source.
    expect(found('Ready[Waiting]\nC["`**Ready**`"]', 0, ['Waiting', 'Ready'])).toBeUndefined();
  });
  it('takes a name for a label where it is written as nothing else', () => {
    const source = 'sequenceDiagram\n  Ann->>Bob: Hello\n  Bob->>Ann: Hello Ann';
    const labels = ['Ann', 'Bob', 'Hello', 'Hello Ann'];
    expect(at(labels, source, 'Ann')).toEqual(['Ann', 0]);
    expect(at(labels, source, 'Ann', 2)).toEqual(['Hello Ann', 6]);
  });
});

describe('a wrapped label', () => {
  const svg = (rows: string[]) => {
    const div = document.createElement('div');
    div.innerHTML = `<svg><text>${rows.map((r) => `<tspan x="0"><tspan>${r}</tspan></tspan>`).join('')}</text><text>next</text></svg>`;
    return div;
  };
  it('is found across its rows, broken at a space or in a word', () => {
    const rows = ['Prepare the', 'soil_with_a_lon', 'g_name'];
    for (const q of ['the soil', 'a_long_name', 'prepare', 'name'])
      expect(highlightSearchMatches(svg(rows), q, 0, false), q).toBe(1);
    const div = svg(rows);
    highlightSearchMatches(div, 'the soil', 0, false);
    expect([...div.querySelectorAll(`[${SEARCH_MARK}]`)].map((m) => m.textContent)).toEqual([
      'the',
      'soil',
    ]);
    expect(div.textContent).toBe(`${rows.join('')}next`);
  });
  it('counts no match that has nothing to mark', () => {
    const div = svg(['abc', 'def']);
    expect(highlightSearchMatches(div, ' ', 0, false)).toBe(0);
    expect(highlightSearchMatches(div, 'abc ', 0, false)).toBe(1);
  });
  it('does not run on into the next one', () => {
    expect(highlightSearchMatches(svg(['One']), 'onenext', 0, false)).toBe(0);
  });
});
