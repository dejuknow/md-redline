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
});
