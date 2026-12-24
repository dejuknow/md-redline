import type { Tree } from '@lezer/common';
import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

/** The reading view's own parser (the markdown pipeline's). No frontmatter:
 *  this reads pieces of a document, any of which can start with a rule. */
const reader = unified().use(remarkParse).use(remarkGfm);

/** The most text to read on a key press: it takes about a millisecond per
 *  kilobyte or two. A longer list keeps its numbers. */
const LIMIT = 20_000;

export interface NumberEdit {
  from: number;
  to: number;
  insert: string;
}

/** What the reading view draws `text` as, bar its list numbers, and the number
 *  of each numbered item by where it starts. */
function read(text: string): { page: string; numbers: Map<number, number> } {
  const numbers = new Map<number, number>();
  const tree = reader.parse(text);
  const walk = (node: Nodes) => {
    if (node.type !== 'list' || !node.ordered) return;
    node.children.forEach((item, i) => {
      const at = item.position?.start.offset;
      if (at !== undefined) numbers.set(at, (node.start ?? 1) + i);
    });
  };
  const page = JSON.stringify(tree, (key, value) => {
    if (key === 'position' || key === 'start') return undefined;
    if (value && typeof value === 'object' && 'type' in value) walk(value as Nodes);
    return value;
  });
  return { page, numbers };
}

/**
 * Whether `edits` to list numbers in `body` (the document as the reading view
 * parses it, `tree` its parse here) change those numbers and nothing else in
 * the reading view, and each to the number it gives that item. Asked of that
 * view's own parser, since the editor's differs from it on what is a list and
 * where code starts. Only the blocks the edits are in are read, with the one
 * on either side, whose reading they could change or depend on.
 */
export function onlyNumbers(body: string, tree: Tree, edits: readonly NumberEdit[]): boolean {
  const first = edits[0].from;
  const last = edits[edits.length - 1].to;
  let start = 0;
  let before = 0;
  let end = body.length;
  let past = false;
  for (let block = tree.topNode.firstChild; block; block = block.nextSibling) {
    if (block.from <= first) {
      start = before;
      before = block.from;
    } else if (block.from > last) {
      end = past ? end : block.to;
      past = true;
    }
  }
  start = body.lastIndexOf('\n', start - 1) + 1;
  if (end - start > LIMIT) return false;
  let text = '';
  let done = start;
  const placed: [at: number, number: number][] = [];
  for (const e of edits) {
    text += body.slice(done, e.from);
    placed.push([text.length, Number(e.insert)]);
    text += e.insert;
    done = e.to;
  }
  const numbered = read(text + body.slice(done, end));
  return (
    placed.every(([at, number]) => numbered.numbers.get(at) === number) &&
    numbered.page === read(body.slice(start, end)).page
  );
}
