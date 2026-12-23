// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { listNumbers } from './listNumbers';
import { parseComments } from '../lib/comment-parser';
import { renderMarkdown } from '../markdown/pipeline';

const MARKER =
  '<!-- @comment{"id":"c1","anchor":"x","text":"t","author":"A","timestamp":"2026-01-01T00:00:00Z"} -->';

/** The numbers edit mode draws, checked to sit on the items' own markers. */
function edit(doc: string): number[] {
  const found = [...listNumbers(doc, markdownLanguage.parser.parse(doc))];
  for (const [at] of found) expect(doc.slice(at)).toMatch(/^\d+[.)]/);
  return found.map(([, number]) => number);
}

/** The numbers the reading view draws, from the page it renders. */
function read(doc: string): number[] {
  const page = document.createElement('div');
  page.innerHTML = renderMarkdown(parseComments(doc).cleanMarkdown);
  return [...page.querySelectorAll<HTMLLIElement>('ol > li')].map((li) => {
    const list = li.parentElement as HTMLOListElement;
    return list.start + [...list.children].indexOf(li);
  });
}

describe("edit mode's list numbers are the reading view's", () => {
  // `M` stands for a comment marker.
  it.each([
    ['1. a\n3. b\n4. c', [1, 2, 3]],
    ['7. a\n7. b', [7, 8]],
    ['1. a\n2.\n9. c', [1, 2, 3]],
    ['1. 5. a\n   9. b\n7. c', [1, 5, 6, 2]],
    ['1. [ ] a\n5. [x] b', [1, 2]],
    ['1. a\n<!-- note -->\n3. b', [1, 3]],
    ['---\ntitle: x\n---\n1. a\nM\n3. b', [1, 2]],
    ['+++\nd = """\n1. a\n2. b\n"""\n+++\n\n1. c\n3. d', [1, 2]],
    ['1. M a\n3. b M\n5. c', [1, 2, 3]],
    // Straight under a paragraph only a 1 opens a list; the rest is text.
    ['1. See\n   4. and\n   7. too\n5. b', [1, 2]],
    ['1. See\n   1. and\n   7. too\n5. b', [1, 1, 2, 2]],
    ['    code\n3. a\n5. b', []],
    ['    code\n\n3. a\n5. b', []],
    ['    code\n\n1. a\n5. b', [1, 2]],
    ['1. See\n   01. and\n   07. too\n5. b', [1, 2]],
    ['1. See\n\n   4. and\n   7. too\n5. b', [1, 4, 5, 2]],
    ['M\n1. a\n3. b', [1, 2]],
    ['1. a\nM\nM\n3. b', [1, 2]],
    ['1. a\n\nM\n\n3. b', [1, 2]],
    ['1. a\nM\n1) b', [1, 1]],
    // A marker at the margin between nested items, and between an item and
    // its own nested block.
    ['1. a\n   1. x\nM\n   2. y\n2. b', [1, 1, 2, 2]],
    ['1. a\n\n   1. x\n\nM\n   2. y\n\n2. b', [1, 1, 2, 2]],
    ['1. a\nM\n   ```\n   x\n   ```\n1. b', [1, 2]],
    ['1. a\nM\n   - x\nM\n3. b', [1, 2]],
    ['> 1. a\n> M\n> 3. b', [1, 2]],
  ])('%j', (source, numbers) => {
    const doc = source.replaceAll('M', MARKER);
    expect(read(doc)).toEqual(numbers);
    expect(edit(doc)).toEqual(numbers);
  });
});
