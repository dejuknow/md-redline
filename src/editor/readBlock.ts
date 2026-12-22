import { markdownLanguage } from '@codemirror/lang-markdown';
import type { SyntaxNode, Tree } from '@lezer/common';

/** Blocks the reading view gives one place in the source however much they
 *  hold: nothing nested in one has a place of its own there
 *  (MARKER_CARRYING_ANCESTORS in the markdown pipeline). */
const CONTAINERS = new Set(['ListItem', 'Blockquote']);

/** The other blocks it gives a place (SOURCE_SPAN_TAGS there). */
const BLOCK = /^(?:Paragraph|Task|FencedCode|CodeBlock|Table|(?:ATX|Setext)Heading\d)$/;

/** Those blocks written as raw HTML. */
const HTML_TAG = /<(\/?)(p|h[1-6]|ul|ol|li|blockquote|pre|table)\b[^>]*>/gi;

/** A footnote's text is drawn at the end of the page, not where it is. */
const FOOTNOTE = /^\[\^[^\]\s]+\]:/;

interface HtmlElement {
  tag: string;
  from: number;
  to: number;
}

/**
 * The raw HTML elements the reading view gives a place, over the whole
 * document: a blank line ends the parser's HTML block, not the element, so
 * one can hold any number of blocks. An item or a paragraph may go unclosed.
 */
function htmlElements(clean: string, tree: Tree): HtmlElement[] {
  const done: HtmlElement[] = [];
  let open: { tag: string; from: number }[] = [];
  const closeFrom = (i: number, to: number) => {
    if (i < 0) return;
    for (const o of open.slice(i)) done.push({ ...o, to });
    open = open.slice(0, i);
  };
  const lastOpen = (...tags: string[]) => open.findLastIndex((o) => tags.includes(o.tag));
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) {
    if (n.name !== 'HTMLBlock') continue;
    for (const m of clean.slice(n.from, n.to).matchAll(HTML_TAG)) {
      const tag = m[2].toLowerCase();
      const at = n.from + m.index;
      if (m[1]) {
        closeFrom(lastOpen(tag), at + m[0].length);
        continue;
      }
      // Every one of these closes a paragraph, and an item the one before it.
      closeFrom(lastOpen('p'), at);
      const item = lastOpen('li');
      if (tag === 'li' && item > lastOpen('ul', 'ol')) closeFrom(item, at);
      open.push({ tag, from: at });
    }
    closeFrom(lastOpen('p'), n.to);
  }
  closeFrom(0, clean.length);
  return done.sort((a, b) => a.from - b.from);
}

/** Whether `block`, at the top of the document, is a footnote's text or one
 *  of its indented later paragraphs (code to this parser). */
function inFootnote(clean: string, block: SyntaxNode): boolean {
  let n: SyntaxNode | null = block;
  while (n?.name === 'CodeBlock') n = n.prevSibling;
  return !!n && FOOTNOTE.test(clean.slice(n.from, n.from + 200).trimStart());
}

/**
 * The block the reading view has for a line of `clean` (the document without
 * its comment markers, which is what that view renders), by where the block
 * starts: the outermost list item or quote around the line, else its
 * paragraph, heading, code block or table. Null for a line it has no place
 * for: a rule, a link definition, a footnote's text, a raw `<div>`, or
 * frontmatter, which ends at `bodyFrom`.
 */
export function readBlocks(clean: string, bodyFrom = 0): (lineStart: number) => number | null {
  // Frontmatter is not Markdown: read as it, `+++` runs on into the text below.
  const body = clean.slice(0, bodyFrom).replace(/[^\n]/g, ' ') + clean.slice(bodyFrom);
  const tree = markdownLanguage.parser.parse(body);
  const html = htmlElements(body, tree);
  // The parser counts a list item's own indent as part of it.
  const textFrom = (pos: number) => pos + /^[^\S\n]*/.exec(body.slice(pos, pos + 1000))![0].length;
  return (lineStart) => {
    const text = textFrom(lineStart);
    const around = html.filter((e) => e.from <= text && text < e.to);
    const outer = around.find((e) => e.tag === 'li' || e.tag === 'blockquote');
    if (outer) return outer.from;
    let found: SyntaxNode | null = null;
    for (let n: SyntaxNode | null = tree.resolveInner(text, 1); n; n = n.parent) {
      if (CONTAINERS.has(n.name) || (!found && BLOCK.test(n.name))) found = n;
    }
    if (found) return inFootnote(body, found) ? null : textFrom(found.from);
    // Raw HTML: the innermost element around the line, or the first it opens.
    const newline = body.indexOf('\n', text);
    const end = newline === -1 ? body.length : newline;
    return (around.at(-1) ?? html.find((e) => e.from >= text && e.from < end))?.from ?? null;
  };
}

/**
 * The block to keep the reader's place by when `pos` (in `clean`) is at the
 * top of the screen: the one its line is in, else the first one below it,
 * else (a file ending in raw HTML) the last one above.
 */
export function readBlockAt(clean: string, pos: number, bodyFrom = 0): number | null {
  const block = readBlocks(clean, bodyFrom);
  const start = pos === 0 ? 0 : clean.lastIndexOf('\n', pos - 1) + 1;
  for (let from = start; ; ) {
    const at = block(from);
    if (at !== null) return at;
    const newline = clean.indexOf('\n', from);
    if (newline === -1) break;
    from = newline + 1;
  }
  for (let from = start; from > 0; ) {
    from = from === 1 ? 0 : clean.lastIndexOf('\n', from - 2) + 1;
    const at = block(from);
    if (at !== null) return at;
  }
  return null;
}
