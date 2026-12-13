import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeStringify from 'rehype-stringify';
import { visit, SKIP } from 'unist-util-visit';
import { visitParents } from 'unist-util-visit-parents';
import { phrasing } from 'hast-util-phrasing';
import { whitespace } from 'hast-util-whitespace';
import type { Root, Element, ElementContent, Comment } from 'hast';
import { rewriteLocalUrls } from './rewriteLocalUrls';
import { MDR_MARKER_PREFIX } from '../lib/comment-parser';

// Allow mark elements (used for comment highlights) and the data-mdr-* attrs
// that the local-link rewriter emits on <a> tags. Note what is NOT here: a
// blanket data-* allowance. rehypeAnnotateSource writes data-src-start /
// data-src-end AFTER this schema runs, and its whole safety argument is that a
// document cannot smuggle its own copy of those through raw HTML.
// Allow className only on elements that remark-gfm / remark-rehype / our
// highlight pipeline actually emit classes on. A wildcard `*` would let
// markdown authors apply arbitrary CSS classes for UI spoofing.
const CLASS_NAME_ELEMENTS = [
  'code',
  'pre',
  'span',
  'li',
  'input',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
] as const;

const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames || []), 'mark'],
  // defaultSchema.protocols.src is ['http', 'https'], which strips the src off
  // any <img> that uses a data: URI, so base64-embedded images render as a
  // broken icon with only their alt text. Allow data: for src so inline images
  // survive. Scripts inside an SVG loaded via <img src> cannot execute, and the
  // DOMPurify pass in sanitize-html.ts independently permits data: only on the
  // media tags (img, source, etc.), so this stays safe.
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src || []), 'data'],
  },
  attributes: {
    ...defaultSchema.attributes,
    mark: ['className', 'dataCommentIds'],
    a: [
      ...(defaultSchema.attributes?.a || []),
      'dataMdrLocalMd',
      'dataMdrFragment',
      'dataMdrLine',
      'dataMdrLocalOther',
      // Local links' destination for screen readers (rewriteLocalUrls).
      'aria-description',
      'target',
      'rel',
    ],
    ...Object.fromEntries(
      CLASS_NAME_ELEMENTS.map((tag) => [
        tag,
        [...(defaultSchema.attributes?.[tag] || []), 'className'],
      ]),
    ),
  },
};

/**
 * Block-level tags that carry their source span. Copying slices the source only
 * when a selection's boundaries line up with one of these; anything finer is
 * rebuilt from the rendered fragment instead, which needs no positions.
 *
 * Deliberately not every element. Annotating inline nodes too grew the rendered
 * HTML of a 118KB document from 134KB to 209KB, and that string is assigned
 * through innerHTML on every render of the layout effect. Blocks alone cost
 * 158KB, a third of the increase, and cover what exact slicing is for: a
 * paragraph, a heading, a list item, a fenced block, a whole table.
 */
const SOURCE_SPAN_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'table',
]);

/**
 * Containers whose markers travel with every line they hold, so a block nested
 * inside one does not slice back to anything clean: a paragraph in a blockquote
 * spans `quoted line\n> more`, with the marker stranded mid-text, and a
 * paragraph in a list item carries the continuation indent. The container's own
 * span is clean, so that is the one worth recording.
 *
 * Table cells are excluded a level up, by being absent from SOURCE_SPAN_TAGS:
 * remark-gfm starts a cell at the preceding pipe, so adjacent cells share a
 * delimiter and neither one slices back to its own content.
 */
const MARKER_CARRYING_ANCESTORS = new Set(['blockquote', 'li']);

/**
 * Record where each block came from in the source, as `data-src-start` and
 * `data-src-end`.
 *
 * Runs AFTER `rehypeSanitize`, and that order is the security property: a
 * document can write `<span data-src-start="0" data-src-end="99999">` in raw
 * HTML, sanitize strips attributes it does not know, and only then does this
 * write the real span. A document cannot forge a range that a copy would slice.
 *
 * Offsets index the string this pipeline was handed, which for the viewer is
 * `cleanMarkdown`: the document with comment markers removed, and the string
 * that belongs on a clipboard.
 */
function rehypeAnnotateSource() {
  return (tree: Root, file: { value: unknown }) => {
    // micromark skips a leading byte-order mark before it starts counting, so
    // every position in a BOM-prefixed document is one short of the string's
    // own index. The spans index the string, since that is what a copy slices.
    const bom = String(file.value).charCodeAt(0) === 0xfeff ? 1 : 0;
    visitParents(tree, 'element', (node: Element, ancestors) => {
      if (!SOURCE_SPAN_TAGS.has(node.tagName)) return;
      if (
        ancestors.some(
          (a) => a.type === 'element' && MARKER_CARRYING_ANCESTORS.has((a as Element).tagName),
        )
      ) {
        return;
      }
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      // Elements the pipeline invents (the table scroll wrappers, the
      // frontmatter box) have no source of their own and get nothing.
      if (start == null || end == null) return;
      node.properties = {
        ...node.properties,
        dataSrcStart: String(start + bom),
        dataSrcEnd: String(end + bom),
      };
    });
  };
}

/**
 * Longest body cell, in characters, that still counts as a compact column.
 * Counted in code points, not rendered width, so a column of full-width (CJK)
 * text can qualify at up to twice the visual width of a Latin one.
 */
const COMPACT_CELL_MAX = 16;
const NOWRAP_CLASS = 'table-cell--nowrap';

function textOf(node: Element | ElementContent): string {
  if (node.type === 'text') return node.value;
  if ('children' in node) return node.children.map((c) => textOf(c as ElementContent)).join('');
  return '';
}

function classListOf(cell: Element): string[] {
  const existing = cell.properties?.className;
  if (existing == null) return [];
  return Array.isArray(existing) ? existing.map(String) : String(existing).split(/\s+/);
}

/**
 * Keep short columns (IDs, priorities, dates, statuses) on one line.
 *
 * With `table-layout: auto`, a table whose long prose column wants the full
 * width squeezes every other column toward its min-content width. A hyphen is a
 * break opportunity, so an ID column of `G-1`, `G-22` collapses to `G-` over
 * `1`. A column whose every body cell is short gets `table-cell--nowrap` on its
 * body cells. Its header gets the class only when it is a single token: a
 * multi-word header still wraps at its spaces, so a table with several short
 * columns under descriptive headers fits the width it fit before. Prose
 * columns are left to wrap, and a table that does grow too wide still scrolls
 * inside its wrapper.
 *
 * Cells are matched by position, so a table that uses colspan or rowspan (raw
 * HTML only; GFM emits neither) opts out entirely rather than guess.
 */
function markCompactColumns(table: Element) {
  const rows: Element[][] = [];
  let spanned = false;
  for (const section of table.children) {
    if (section.type !== 'element') continue;
    const sectionRows =
      section.tagName === 'tr'
        ? [section]
        : section.children.filter((r): r is Element => r.type === 'element' && r.tagName === 'tr');
    for (const row of sectionRows) {
      const cells = row.children.filter(
        (c): c is Element => c.type === 'element' && (c.tagName === 'td' || c.tagName === 'th'),
      );
      // The class is the pipeline's to give: drop any copy an author wrote in
      // raw HTML, so a document can't force a prose cell onto one line.
      for (const cell of cells) {
        const classes = classListOf(cell);
        if (classes.includes(NOWRAP_CLASS)) {
          cell.properties = {
            ...cell.properties,
            className: classes.filter((c) => c !== NOWRAP_CLASS),
          };
        }
      }
      if (
        cells.some(
          (c) => Number(c.properties?.colSpan ?? 1) > 1 || Number(c.properties?.rowSpan ?? 1) > 1,
        )
      ) {
        spanned = true;
      }
      rows.push(cells);
    }
  }
  if (spanned) return;
  let columnCount = 0;
  for (const cells of rows) columnCount = Math.max(columnCount, cells.length);
  for (let col = 0; col < columnCount; col++) {
    const column = rows.map((cells) => cells[col]).filter((cell) => cell != null);
    const body = column.filter((cell) => cell.tagName === 'td');
    if (body.length === 0) continue;
    if (body.some((cell) => [...textOf(cell).trim()].length > COMPACT_CELL_MAX)) continue;
    for (const cell of column) {
      if (cell.tagName === 'th' && /\s/.test(textOf(cell).trim())) continue;
      cell.properties = { ...cell.properties, className: [...classListOf(cell), NOWRAP_CLASS] };
    }
  }
}

/**
 * Wrap every <table> in a horizontal-scroll container so wide tables scroll
 * within their own box instead of being clipped by the sheet's `overflow: clip`
 * (which can't become `auto` without capturing the sticky rail header — see the
 * `.doc-sheet` comment in index.css). Structure:
 *   div.table-scroll > div.table-scroll__viewport > table
 * The outer div anchors the edge-fade cue; the inner div is the scrollport.
 * Only elements are wrapped, so text nodes are untouched and comment anchoring
 * is unaffected.
 */
function rehypeWrapTables() {
  return (tree: Root) => {
    visit(tree, 'element', (node: Element, index, parent) => {
      if (node.tagName !== 'table' || parent == null || typeof index !== 'number') {
        return;
      }
      markCompactColumns(node);
      const viewport: Element = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-scroll__viewport'] },
        children: [node],
      };
      const wrapper: Element = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-scroll'] },
        children: [viewport],
      };
      parent.children[index] = wrapper;
      // Don't descend into the wrapper we just inserted (it re-contains the
      // table); resume after it.
      return [SKIP, index + 1];
    });
  };
}

/**
 * Render a frontmatter block as visible document content.
 *
 * Frontmatter is content in a review tool: a skill file's `description` is the
 * text an agent reads to decide whether to load the skill, an ADR's `status`
 * is a claim someone will want to argue with. remark-rehype has no handler for
 * `yaml` / `toml` nodes, so without this they never reach the HTML.
 *
 * The emitted text is byte-identical to the source, fences excluded. That is a
 * hard requirement, not a stylistic one: comments anchor by searching the raw
 * markdown for the text the DOM handed us, so any transformation here (a
 * prettified key, a stripped quote, a re-wrapped fold) means `insertComment`
 * can't find the anchor and returns the document unchanged, so the comment
 * vanishes with no marker and no error. Style it with CSS, never by rewriting
 * the string.
 *
 * Keys are wrapped in a span for styling only; the delimiter and value stay in
 * their own text nodes so the concatenated text still matches the source. Key
 * detection is a line-shape heuristic, not a YAML parse, so it is deliberately
 * confined to styling: nothing downstream may depend on which runs get the
 * span.
 */
function frontmatterHandler(_state: unknown, node: { value: string }): Element | undefined {
  // An empty block (`---\n---`) would otherwise render as a bare tinted box
  // above the first heading. Returning undefined drops the node entirely.
  if (node.value.trim() === '') return undefined;

  const children: (Element | { type: 'text'; value: string })[] = [];
  const lines = node.value.split('\n');

  // A folded value continues on deeper-indented lines, and those lines
  // routinely contain a colon of their own: a URL, a ratio, a time, a wrapped
  // "Note: ...". Matching key shape alone paints `http` and `3` as keys. A
  // continuation is a deeper-indented line following a key that already had a
  // value on it; a deeper-indented line under a key with NO inline value is a
  // nested key or a list item, which is a different thing. Presentation only:
  // either way the emitted text is unchanged.
  let lastKeyIndent = -1;
  let lastKeyHadValue = false;

  lines.forEach((line, index) => {
    // `key:` for YAML, `key =` for TOML. Anything else (list items, nested
    // maps, folded continuation lines) passes through untouched.
    const keyed = /^([ \t]*)([A-Za-z0-9_.-]+)([ \t]*[:=])(.*)$/.exec(line);
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    const isContinuation = lastKeyHadValue && indent > lastKeyIndent;
    if (keyed && !isContinuation) {
      const [, leading, key, delimiter, rest] = keyed;
      lastKeyIndent = indent;
      lastKeyHadValue = rest.trim().length > 0;
      if (leading) children.push({ type: 'text', value: leading });
      children.push({
        type: 'element',
        tagName: 'span',
        properties: { className: ['doc-frontmatter__key'] },
        children: [{ type: 'text', value: key }],
      });
      children.push({ type: 'text', value: delimiter + rest });
    } else if (line) {
      children.push({ type: 'text', value: line });
    }
    if (index < lines.length - 1) children.push({ type: 'text', value: '\n' });
  });

  return {
    type: 'element',
    tagName: 'div',
    properties: { className: ['doc-frontmatter'] },
    children: children as Element['children'],
  };
}

/**
 * Build the span for one ordinary HTML comment. Its only text is the comment
 * body; the `<!--` / `-->` delimiters are `::before` / `::after`. The body must
 * stay a contiguous substring of the source, because `insertComment` anchors by
 * searching the raw markdown for the text the DOM hands it. Always a `<span>`,
 * so it is valid in both phrasing and flow context.
 */
export function buildHtmlCommentElement(
  value: string,
  opts: { block: boolean; pre: boolean },
): Element {
  const className = ['doc-html-comment'];
  // `pre` already owns its line, so it replaces `block` rather than adding to it.
  if (opts.pre) className.push('doc-html-comment--pre');
  else if (opts.block) className.push('doc-html-comment--block');
  return {
    type: 'element',
    tagName: 'span',
    properties: { className },
    children: [{ type: 'text', value }],
  };
}

/**
 * Replace each ordinary HTML comment with a span, between `rehypeRaw` (which
 * creates comment nodes) and `rehypeSanitize` (which drops them). A comment left
 * as a node is still dropped, which is how hidden and option-off comments stay
 * invisible. A value starting with `MDR_MARKER_PREFIX` is a malformed marker
 * that `parseComments` could not strip, and stays hidden.
 */
function rehypeRenderHtmlComments(options: {
  renderHtmlComments: boolean;
  hiddenCommentPrefixes: string[];
}) {
  return (tree: Root) => {
    if (!options.renderHtmlComments) return;
    const shown: { node: Comment; index: number; parent: Root | Element }[] = [];
    visit(tree, 'comment', (node: Comment, index, parent) => {
      if (parent == null || typeof index !== 'number') return;
      if (!isHtmlCommentShown(node.value, options)) return;
      shown.push({ node, index, parent });
    });
    // Classify every comment before replacing any, so a converted comment's
    // <span> does not count as a phrasing sibling of the next one.
    const layouts = shown.map(({ node, parent }) => ({
      // Inline when it flows with its siblings: non-blank text or a phrasing
      // element. Otherwise it owns its line.
      block: !parent.children.some(
        (sibling) =>
          sibling !== node && (sibling.type === 'text' ? !whitespace(sibling) : phrasing(sibling)),
      ),
      // A body that spans lines keeps its line breaks and alignment.
      pre: node.value.includes('\n'),
    }));
    shown.forEach(({ node, index, parent }, i) => {
      const { block, pre } = layouts[i];
      // With the delimiters on their own lines, the separator whitespace after
      // `<!--` and before `-->` would show as a stray indent and a blank line.
      // Trimming only those edges keeps the text a contiguous substring of the
      // source, which is what anchoring needs.
      const value = pre
        ? node.value.replace(/^[ \t]*\n?/, '').replace(/\n?[ \t]*$/, '')
        : node.value;
      parent.children[index] = buildHtmlCommentElement(value, { block, pre });
    });
  };
}

/** Which ordinary HTML comments the rendered view shows (Settings). */
export interface HtmlCommentVisibility {
  renderHtmlComments: boolean;
  hiddenCommentPrefixes: readonly string[];
}

/** Whether the rendered view shows an HTML comment whose inner text is `value`. */
export function isHtmlCommentShown(value: string, visibility: HtmlCommentVisibility): boolean {
  if (!visibility.renderHtmlComments) return false;
  // A malformed marker that parseComments could not strip.
  if (value.startsWith(MDR_MARKER_PREFIX)) return false;
  // An empty comment is never a note. CommonMark itself uses `<!-- -->` to
  // end a list, so rendering it would put a stray `<!-- -->` on the page.
  if (value.trim() === '') return false;
  return !isHiddenComment(value, visibility.hiddenCommentPrefixes);
}

/**
 * True when the body, after `trimStart`, starts with a prefix. A prefix ending
 * in a letter or digit must end on a word boundary, so `more` does not hide
 * `moreover`; a hyphen is a boundary, so `markdownlint-disable` covers
 * `markdownlint-disable-next-line`.
 */
function isHiddenComment(value: string, prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return false;
  // Case-sensitive on purpose: directives are lowercase or fixed-case, while a
  // person's note starts with a capital ("More thought needed...").
  const body = value.trimStart();
  return prefixes.some(
    (prefix) =>
      body.startsWith(prefix) &&
      !(WORD_CHAR.test(prefix.slice(-1)) && WORD_CHAR.test(body.charAt(prefix.length))),
  );
}

const WORD_CHAR = /^[\p{L}\p{N}]$/u;

interface ProcessorOptions {
  allowFrontmatter?: boolean;
  keepLineBreaks?: boolean;
  renderHtmlComments?: boolean;
  hiddenCommentPrefixes?: string[];
}

/**
 * Source ranges `[start, end)` of the HTML comments the rendered view of
 * `markdown` (a whole document) does not show, in document order. A selection
 * made there has none of their text, so the anchor search leaves them out
 * when it compares (#206).
 *
 * Read off the renderer's own HTML parse (rehype-raw), which knows what is a
 * comment: not `<!--` in code, escaped, alone in prose, or inside a
 * `<textarea>`; `<!-->` is an empty one and `--!>` closes one. That parse
 * gives each comment's start in the source but not always its end (a comment
 * spanning lines loses the indent or `> ` of each continuation line), so the
 * end is read from the source. A comment whose start does not check out, or
 * with no closer, is left in: the search then behaves as it did before.
 * Sorted by start.
 */
export function findHiddenHtmlComments(
  markdown: string,
  visibility: HtmlCommentVisibility,
): { start: number; end: number }[] {
  if (!markdown.includes('<!--')) return [];
  const key = `${visibility.renderHtmlComments}\u0000${visibility.hiddenCommentPrefixes.join('\u0000')}\u0000${markdown}`;
  const cached = hiddenCommentsCache.get(key);
  if (cached) return cached;
  const processor = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ['yaml', 'toml'])
    .use(remarkGfm)
    .use(remarkRehype, {
      allowDangerousHtml: true,
      handlers: { yaml: frontmatterHandler, toml: frontmatterHandler },
    })
    .use(rehypeRaw);
  const tree = processor.runSync(processor.parse(markdown)) as Root;
  // Positions leave out a leading byte-order mark; see rehypeAnnotateSource.
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  const hidden: { start: number; end: number }[] = [];
  visit(tree, 'comment', (node: Comment) => {
    const at = node.position?.start.offset;
    if (at === undefined || isHtmlCommentShown(node.value, visibility)) return;
    const start = at + bom;
    if (!markdown.startsWith('<!--', start)) return;
    const end = htmlCommentEnd(markdown, start);
    if (end !== null) hidden.push({ start, end });
  });
  // Tree order is not source order: the HTML parser moves content it cannot
  // nest, out of a table say. The anchor search needs the ranges in order.
  hidden.sort((a, b) => a.start - b.start);
  if (hiddenCommentsCache.size >= 4) {
    hiddenCommentsCache.delete(hiddenCommentsCache.keys().next().value as string);
  }
  hiddenCommentsCache.set(key, hidden);
  return hidden;
}

// The placement check runs on every selection; the document rarely changes.
const hiddenCommentsCache = new Map<string, { start: number; end: number }[]>();

/**
 * Where the comment opening at `start` ends, by HTML's rules: `<!-->` and
 * `<!--->` are empty comments and `--!>` closes one as `-->` does. Null when
 * nothing closes it.
 */
function htmlCommentEnd(markdown: string, start: number): number | null {
  const open = start + 4;
  if (markdown.startsWith('>', open)) return open + 1;
  if (markdown.startsWith('->', open)) return open + 2;
  const close = markdown.indexOf('-->', open);
  const bangClose = markdown.indexOf('--!>', open);
  if (bangClose !== -1 && (close === -1 || bangClose < close)) return bangClose + 4;
  return close === -1 ? null : close + 3;
}

function buildProcessor(filePath?: string, options: ProcessorOptions = {}) {
  const {
    allowFrontmatter = true,
    keepLineBreaks = false,
    renderHtmlComments = false,
    hiddenCommentPrefixes = [],
  } = options;
  const processor = unified().use(remarkParse);
  // Frontmatter is defined as being at offset 0 of the DOCUMENT. A caller
  // rendering a fragment (the diff overlay renders one segment at a time) has
  // a string whose offset 0 is somewhere in the middle of the file, so leaving
  // this on invents a frontmatter block out of any `---` that happens to start
  // a segment.
  if (allowFrontmatter) processor.use(remarkFrontmatter, ['yaml', 'toml']);
  processor.use(remarkGfm);
  // A single newline is a soft break in CommonMark and renders as a space.
  // remark-breaks turns each one into a hard break instead. The visible text
  // does not change: remark-rehype emits every break as a <br> followed by a
  // "\n" text node, so the DOM text that comment anchoring searches reads the
  // same with the setting on or off.
  if (keepLineBreaks) processor.use(remarkBreaks);
  return (
    processor
      .use(remarkRehype, {
        allowDangerousHtml: true,
        handlers: { yaml: frontmatterHandler, toml: frontmatterHandler },
      })
      .use(rehypeRaw)
      .use(rewriteLocalUrls, { filePath })
      .use(rehypeRenderHtmlComments, { renderHtmlComments, hiddenCommentPrefixes })
      .use(rehypeSanitize, sanitizeSchema)
      // AFTER rehypeSanitize, for the reason rehypeAnnotateSource's own docstring
      // gives: a document cannot forge data-src-* through raw HTML if the real
      // attributes are written once sanitize has already stripped the fakes.
      .use(rehypeAnnotateSource)
      .use(rehypeWrapTables)
      .use(rehypeStringify)
  );
}

export interface RenderOptions {
  /**
   * Whether the string being rendered is a whole document. Fragments (a diff
   * segment, say) must pass false: frontmatter is an offset-0 construct and a
   * fragment's offset 0 is not the document's.
   */
  allowFrontmatter?: boolean;
  /**
   * Render a single newline in the source as a line break rather than a
   * space. Off by default, which is CommonMark and what GitHub's file view does.
   */
  keepLineBreaks?: boolean;
  /** Render ordinary HTML comments. Off by default, so option-less callers drop them. */
  renderHtmlComments?: boolean;
  /** Hide comments whose body starts with one of these prefixes. */
  hiddenCommentPrefixes?: string[];
}

export function renderMarkdown(
  markdown: string,
  filePath?: string,
  options: RenderOptions = {},
): string {
  const {
    allowFrontmatter = true,
    keepLineBreaks = false,
    renderHtmlComments = false,
    hiddenCommentPrefixes = [],
  } = options;
  const file = buildProcessor(filePath, {
    allowFrontmatter,
    keepLineBreaks,
    renderHtmlComments,
    hiddenCommentPrefixes,
  }).processSync(markdown);
  return String(file);
}
