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
 *  reading view: straight under a paragraph, a list may only start with a
 *  plain `1`. Inside a numbered item the editor's parser takes any number. */
function isText(text: string, list: SyntaxNode, first: number): boolean {
  const before = list.prevSibling;
  if (
    /^1[.)]/.test(text.slice(first, first + 2)) ||
    !before ||
    !/^(?:Paragraph|Task)$/.test(before.name)
  )
    return false;
  return text.slice(before.to, list.from).split('\n').length <= 2;
}

/** A line that could open a list. */
const NUMBERED_LINE = /^[ \t>]*\d+[.)]/m;

/** Each numbered item's number, by where its marker starts in `text`: counted
 *  up from the list's first, whatever is typed. */
function countIn(text: string, tree: Tree): [at: number, number: number][] {
  const out: [number, number][] = [];
  tree.iterate({
    enter: (n) => {
      if (!WALK.has(n.name)) return false;
      if (n.name !== 'OrderedList') return true;
      let next: number | null = null;
      for (const item of n.node.getChildren('ListItem')) {
        const mark = item.getChild('ListMark');
        if (!mark) continue;
        if (next === null && isText(text, n.node, mark.from)) return false;
        const number: number = next ?? parseInt(text.slice(mark.from, mark.to), 10);
        out.push([mark.from, number]);
        next = number + 1;
      }
      return true;
    },
  });
  return out.sort((a, b) => a[0] - b[0]);
}

/**
 * The number the reading view gives each numbered item, by where the item's
 * marker starts in `doc`. That view strips the comment markers before it
 * parses, and one on a line of its own ends a list for a parser that sees it
 * (or ends only the outer one, so a nested item after it reads as the outer
 * list's), so a document with markers is counted in its stripped text and the
 * places mapped back. So is one with a numbered line in its frontmatter, which
 * the parser would run on into the body's list. `tree` is the document's own
 * parse, enough for any other.
 */
export function listNumbers(doc: string, tree: Tree): Map<number, number> {
  const stripped = getStrippedMarkerRanges(doc);
  const matter = getFrontmatterRange(doc);
  const matterLists = !!matter && NUMBERED_LINE.test(doc.slice(matter.start, matter.end));
  if (!stripped.length && !matterLists) return new Map(countIn(doc, tree));
  let clean = '';
  let end = 0;
  for (const range of stripped) {
    clean += doc.slice(end, range.start);
    end = range.end;
  }
  clean += doc.slice(end);
  // Frontmatter is not Markdown: blanked, as readBlocks does.
  const bodyFrom = getFrontmatterRange(clean)?.end ?? 0;
  const body = clean.slice(0, bodyFrom).replace(/[^\n]/g, ' ') + clean.slice(bodyFrom);
  const out = new Map<number, number>();
  let shift = 0;
  let i = 0;
  for (const [at, number] of countIn(body, blockParser.parse(body))) {
    for (; i < stripped.length && stripped[i].start <= at + shift; i++)
      shift += stripped[i].end - stripped[i].start;
    out.set(at + shift, number);
  }
  return out;
}
