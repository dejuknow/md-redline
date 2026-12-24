import type { Line, Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

/**
 * Where a block inside a list item or a quote sits. The reading view nests
 * boxes, so everything in an item starts at the item's text and everything
 * in a quote starts past the quote's rule. The editor has one flat run of
 * lines, so each line of a nested block is set in by the same amount, and the
 * indent its source carries is hidden.
 */

/** The list items around `node`: how many are inside the outermost quote it
 *  is in, or how many there are at all when it is in none. */
export function itemsAround(node: SyntaxNode): { items: number; quoted: boolean } {
  let items = 0;
  let quoted = false;
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === 'ListItem') items++;
    else if (p.name === 'Blockquote') quoted = true;
  }
  return { items, quoted };
}

export interface Lead {
  from: number;
  to: number;
}

/**
 * The indent each line of a fenced block carries because of where the block
 * sits, by line number: the item's indent (past the quote marks, when it is
 * in a quote), and the fence's own, which the reading view takes off every
 * line of the code too. A quoted code line's is its `>` as well: the block
 * scrolls sideways, and the margin the mark shows in elsewhere does not. Not
 * the fence line that opens a list item, whose marker comes before it. Lines
 * with none are left out.
 */
export function fenceLeads(doc: Text, fence: SyntaxNode): Map<number, Lead> {
  const out = new Map<number, Lead>();
  const marks = fence.getChildren('CodeMark');
  if (!marks.length) return out;
  // Most code: at the top of the document, from the first column.
  if (!fence.parent?.parent && doc.lineAt(marks[0].from).from === marks[0].from) return out;
  const add = (line: Line, from: number, to: number) => {
    if (to > from && /^[ \t>]+$/.test(doc.sliceString(from, to)))
      out.set(line.number, { from, to });
  };
  // Where each quoted line's text starts: past its last `>` and one space.
  const quoteEnds = new Map<number, number>();
  for (const q of fence.getChildren('QuoteMark')) {
    const line = doc.lineAt(q.from);
    const end = doc.sliceString(q.to, q.to + 1) === ' ' ? q.to + 1 : q.to;
    quoteEnds.set(line.number, Math.max(quoteEnds.get(line.number) ?? 0, end));
  }
  const open = doc.lineAt(marks[0].from);
  // The parser hangs the opening line's own marks on the blocks around it.
  const opening = /^[ \t]*(?:>[ \t]?)*/.exec(open.text)![0];
  const lastQuote = opening.lastIndexOf('>');
  const openText = lastQuote < 0 ? 0 : lastQuote + (opening[lastQuote + 1] === ' ' ? 2 : 1);
  add(open, open.from + openText, marks[0].from);

  // One node a line where the lines are indented or quoted.
  const starts = new Map<number, number>();
  for (const t of fence.getChildren('CodeText')) {
    const line = doc.lineAt(t.from);
    if (t.from < line.to) starts.set(line.number, t.from);
  }
  const last = doc.lineAt(fence.to).number;
  const startOf = (line: Line) => quoteEnds.get(line.number) ?? line.from;
  // The columns of the item's indent, from the first line with text on it.
  let base = 0;
  for (const [n, at] of starts) {
    base = at - startOf(doc.line(n));
    break;
  }
  const own = out.get(open.number);
  const extra = own ? Math.max(0, own.to - own.from - base) : 0;
  for (let n = open.number + 1; n <= last; n++) {
    const line = doc.line(n);
    const from = Math.min(startOf(line), line.to);
    if (marks.length > 1 && n === last) {
      add(line, from, marks[marks.length - 1].from);
      continue;
    }
    const at = starts.get(n);
    const spaces = /^[ \t]*/.exec(doc.sliceString(from, line.to))![0].length;
    const strip = at !== undefined && at >= from ? at - from + extra : base + extra;
    add(line, line.from, from + Math.min(spaces, strip));
  }
  return out;
}

/** Whether `line` is the fence's opening or closing line. */
export const isFenceMarkLine = (fence: SyntaxNode, line: Line): boolean =>
  // The ends only: a long block has a node a line, and each line asks.
  [fence.firstChild, fence.lastChild].some(
    (m) => m?.name === 'CodeMark' && m.from >= line.from && m.to <= line.to,
  );

/** The fenced block `line` is in, or null. */
export function fenceAt(tree: Tree, line: Line): SyntaxNode | null {
  let fence: SyntaxNode | null = null;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (n.name === 'FencedCode') fence = n.node;
      return !fence;
    },
  });
  return fence;
}

/**
 * Where each line of a nested fence starts for the caret and the keys, by line
 * number: past its hidden indent, and past the quote marks before a fence.
 * Not the fence that opens a list item, which starts after a marker, nor a
 * line with nothing before its text.
 */
export function codeStarts(doc: Text, fence: SyntaxNode): Map<number, number> {
  const out = new Map([...fenceLeads(doc, fence)].map(([n, lead]) => [n, lead.to]));
  for (const mark of fence.getChildren('CodeMark')) {
    const line = doc.lineAt(mark.from);
    if (mark.from > line.from && /^[ \t>]+$/.test(doc.sliceString(line.from, mark.from)))
      out.set(line.number, mark.from);
  }
  return out;
}

/** Where the text of `line` starts when it is a line of fenced code. */
export function codeStart(doc: Text, tree: Tree, line: Line): number {
  const fence = fenceAt(tree, line);
  return (fence && codeStarts(doc, fence).get(line.number)) ?? line.from;
}

/** What a line of the block opens with: what stands before its opening
 *  fence, an item's marker as spaces. */
export function codeIndent(doc: Text, fence: SyntaxNode): string {
  const { from } = fence.firstChild!;
  return doc.sliceString(doc.lineAt(from).from, from).replace(/[^>\s]/g, ' ');
}
