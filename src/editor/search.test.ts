// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { findMatches } from './search';
import { markerRanges } from './comments';
import { renderMarkdown } from '../markdown/pipeline';
import { highlightSearchMatches } from '../components/MarkdownViewer';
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
  it('advances by the real match length, not the case-folded length', () => {
    const text = 'İİ';
    const m = findMatches(text, 'İ', []);
    expect(m).toEqual([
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
});
