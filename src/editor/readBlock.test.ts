import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../markdown/pipeline';
import { parseComments } from '../lib/comment-parser';
import { readBlockAt, readBlocks } from './readBlock';

/** Each line of `doc` that is not blank, with the block named for it. */
function named(doc: string): [string, number | null][] {
  const block = readBlocks(doc);
  let from = 0;
  const out: [string, number | null][] = [];
  for (const line of doc.split('\n')) {
    if (line.trim()) out.push([line.trim(), block(from)]);
    from += line.length + 1;
  }
  return out;
}

/** Where the reading view's smallest block around a position starts: the one
 *  applyRenderedAnchor would pick. */
function rendered(doc: string, pos: number): number | null {
  const spans = [...renderMarkdown(doc).matchAll(/data-src-start="(\d+)" data-src-end="(\d+)"/g)]
    .map((m) => ({ start: Number(m[1]), end: Number(m[2]) }))
    .filter((s) => s.start <= pos && pos < s.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  return spans[0]?.start ?? null;
}

describe('readBlocks', () => {
  it.each([
    ['nested lists', '- one\n  - two\n    - three\n- four\n  - five'],
    ['an indented list', 'Para.\n\n - one\n - two\n   - three'],
    ['a list item of paragraphs', '1. one\n\n   two\n\n   three'],
    ['a quote', '> one\n>\n> - two\n> - three'],
    ['a quote in a list item', '- one\n\n  > two\n  > three'],
    ['a code block', '```js\nconst a = 1;\n\nconst b = 2;\n```'],
    ['code in a list item', '- one\n\n  ```js\n  const a = 1;\n  ```'],
    ['a paragraph over lines', 'one  \ntwo\nthree'],
    ['a table', '| a | b |\n|---|---|\n| c | d |'],
    ['headings', '# one\n\ntwo\n---'],
    ['a raw HTML table', '<table>\n<tr><td>a</td></tr>\n<tr><td>b</td></tr>\n</table>\n\nnext'],
    ['a raw HTML heading', '<h1 align="center">\n  <b>one</b>\n</h1>\n\nnext'],
    ['a raw HTML list', '<ul>\n<li>one</li>\n<li>two\nthree</li>\n</ul>\n\nnext'],
    [
      'a raw HTML list with its items unclosed',
      '<ul>\n<li>one\n<li>two\nmore\n<li>three\n</ul>\n\nnext',
    ],
    ['a raw HTML quote of paragraphs', '<blockquote>\n\none\n\n- two\n\n</blockquote>\n\nnext'],
    [
      'a raw HTML table with a blank line',
      '<table>\n<tr><td>a</td></tr>\n\n<tr><td>b</td></tr>\n</table>\n\nnext',
    ],
  ])('names the block the reading view has for each line of %s', (_, doc) => {
    for (const [line, start] of named(doc)) {
      expect(start, line).not.toBeNull();
      // Named by its start, so the reading view finds that very block.
      expect(rendered(doc, start!), line).toBe(start);
    }
  });

  it('names the outer block for a line far inside it', () => {
    const doc = '- one\n  - two\n    - three\n\n> four\n>\n> five';
    expect(named(doc).map(([, at]) => at)).toEqual([0, 0, 0, 27, 27, 27]);
  });

  it('gives no place to what the reading view has none for', () => {
    const doc =
      '<div>\n<b>x</b>\n</div>\n\n***\n\n[a]: https://example.com\n\n[^1]: Drawn at the end.\n\n    So is this.';
    expect(named(doc).map(([, at]) => at)).toEqual(Array(7).fill(null));
  });

  it('does not read frontmatter as part of the text below it', () => {
    const doc = '+++\nt = "x"\n+++\nPara one';
    expect(readBlocks(doc, 15)(16)).toBe(16);
  });

  it('keeps a list whole across a comment marker on a line of its own', () => {
    const raw = '- one\n<!-- @comment{"id":"a","anchor":"two"} -->\n  - two\n  - three\n';
    const clean = parseComments(raw).cleanMarkdown;
    expect(named(clean).map(([, at]) => at)).toEqual([0, 0, 0]);
  });
});

describe('readBlockAt', () => {
  const doc = '---\na: 1\n---\n\n# One\n\n- two\n\n  three\n\n<div>\nx\n</div>\n';
  it.each([
    ['frontmatter goes to the first block below', 'a: 1', '# One'],
    ['a line far in an item goes to the item', 'three', '- two'],
    ['raw HTML with nothing below goes to the last block above', 'x\n', '- two'],
  ])('%s', (_, at, block) => {
    expect(readBlockAt(doc, doc.indexOf(at), doc.indexOf('\n\n#'))).toBe(doc.indexOf(block));
  });

  it('goes to the first block below a blank line', () => {
    expect(readBlockAt('one\n\ntwo', 4)).toBe(5);
  });

  it('is null when nothing has a place', () => {
    expect(readBlockAt('<div>\nx\n</div>', 6)).toBeNull();
    expect(readBlockAt('', 0)).toBeNull();
  });
});
