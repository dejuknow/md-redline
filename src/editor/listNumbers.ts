import { markdownLanguage } from '@codemirror/lang-markdown';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { MarkdownParser } from '@lezer/markdown';
import { getFrontmatterRange, getStrippedMarkerRanges } from '../lib/comment-parser';

/** The editor's parser without what goes inside a paragraph, which no count
 *  needs: it takes half the time, and this runs on every keystroke. */
const blockParser = (markdownLanguage.parser as MarkdownParser).configure({
  remove: [
    'Escape',
    'Entity',
    'InlineCode',
    'HTMLTag',
    'Emphasis',
    'Strikethrough',
    'HardBreak',
    'Link',
    'Image',
    'Autolink',
    'Subscript',
    'Superscript',
    'Emoji',
    'LinkEnd',
  ],
});

/** The nodes a list can sit in; the walk below enters nothing else. */
const WALK = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem']);

/** Whether `list`, whose first marker is at `first`, is only text to the
 *  reading view: straight under a paragraph, or anywhere under indented code,
 *  a list may only start with a plain `1`. The editor's parser takes any
 *  number under code, and under a paragraph inside a numbered item. */
function isText(text: string, list: SyntaxNode, first: number): boolean {
  const before = list.prevSibling?.name ?? '';
  if (/^1[.)]/.test(text.slice(first, first + 2))) return false;
  if (before === 'CodeBlock') return true;
  if (before !== 'Paragraph' && before !== 'Task') return false;
  return text.slice(list.prevSibling!.to, list.from).split('\n').length <= 2;
}

/** A line that could open a list. */
const NUMBERED_LINE = /^[ \t>]*\d+[.)]/m;

/** A numbered item: where its marker starts, and the number typed there. */
export interface NumberedItem {
  at: number;
  /** Where it is in the text without comment markers. */
  read: number;
  typed: number;
}

/** The numbered lists of `text`, in no set order, each with its items. */
function listsIn(text: string, tree: Tree): NumberedItem[][] {
  const out: NumberedItem[][] = [];
  tree.iterate({
    enter: (n) => {
      if (!WALK.has(n.name)) return false;
      if (n.name !== 'OrderedList') return true;
      const items: NumberedItem[] = [];
      for (const item of n.node.getChildren('ListItem')) {
        const mark = item.getChild('ListMark');
        if (mark)
          items.push({
            at: mark.from,
            read: mark.from,
            typed: parseInt(text.slice(mark.from, mark.to), 10),
          });
      }
      if (!items.length || isText(text, n.node, items[0].at)) return false;
      out.push(items);
      return true;
    },
  });
  return out;
}

/** `doc` as the reading view parses it, without its comment markers (the
 *  `stripped` ranges). Frontmatter is not Markdown: blanked, as readBlocks does. */
function readText(doc: string, stripped: readonly { start: number; end: number }[]): string {
  let clean = '';
  let end = 0;
  for (const range of stripped) {
    clean += doc.slice(end, range.start);
    end = range.end;
  }
  clean += doc.slice(end);
  const bodyFrom = getFrontmatterRange(clean)?.end ?? 0;
  return clean.slice(0, bodyFrom).replace(/[^\n]/g, ' ') + clean.slice(bodyFrom);
}

/**
 * The numbered lists of `doc` as the reading view has them. That view strips
 * the comment markers before it parses, and one on a line of its own ends a
 * list for a parser that sees it (or ends only the outer one, so a nested
 * item after it reads as the outer list's), so a document with markers is
 * read in its stripped text and the places mapped back. So is one with a
 * numbered line in its frontmatter, which the parser would run on into the
 * body's list. `tree` is the document's own parse, enough for any other.
 */
export function numberedLists(doc: string, tree: Tree): NumberedItem[][] {
  const stripped = getStrippedMarkerRanges(doc);
  const matter = getFrontmatterRange(doc);
  const matterLists = !!matter && NUMBERED_LINE.test(doc.slice(matter.start, matter.end));
  return stripped.length || matterLists ? readLists(doc).lists : listsIn(doc, tree);
}

/** The numbered lists of `doc` from a fresh parse, with the text that was
 *  parsed (`doc` as the reading view parses it) and its tree. */
export function readLists(doc: string): { lists: NumberedItem[][]; body: string; tree: Tree } {
  const stripped = getStrippedMarkerRanges(doc);
  const body = readText(doc, stripped);
  const tree = blockParser.parse(body);
  const lists = listsIn(body, tree);
  let shift = 0;
  let i = 0;
  for (const item of lists.flat().sort((a, b) => a.at - b.at)) {
    for (; i < stripped.length && stripped[i].start <= item.at + shift; i++)
      shift += stripped[i].end - stripped[i].start;
    item.at += shift;
  }
  return { lists, body, tree };
}

/** The number the reading view gives each numbered item, by where the item's
 *  marker starts in `doc`: counted up from its list's first, whatever is typed. */
export function listNumbers(doc: string, tree: Tree): Map<number, number> {
  return new Map(
    numberedLists(doc, tree)
      .flatMap((items) => items.map((item, i): [number, number] => [item.at, items[0].typed + i]))
      .sort((a, b) => a[0] - b[0]),
  );
}
