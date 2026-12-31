import {
  displayAnchor,
  getEffectiveStatus,
  type MdComment,
  type ParseResult,
  type CommentReply,
  type DecisionSpec,
  type DecidedRecord,
  type Verdict,
} from '../types';
import { randomId } from './random-id';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import { decodeNumericCharacterReference } from 'micromark-util-decode-numeric-character-reference';

// Match <!-- @comment{...JSON...} --> — use dotall flag so JSON with
// newlines in string values is matched correctly.
const COMMENT_PATTERN = /<!-- @comment(\{.*?\}) -->/gs;

/**
 * Factory for a fresh comment-marker regex. Returns a NEW RegExp every call
 * so concurrent users (multiple components, recursive parses, code paths
 * that interleave) cannot clobber each other's `lastIndex`. Always prefer
 * this over keeping a module-scoped instance — sharing a stateful /g regex
 * is a footgun, even when each caller dutifully resets `lastIndex`.
 */
export function createCommentMarkerRegex(): RegExp {
  return /<!-- @comment\{.*?\} -->/gs;
}

/**
 * How the inner text of one of mdr's own `<!-- @comment{...} -->` markers
 * begins. The render pipeline and RawView both tell markers from ordinary HTML
 * comments with it.
 */
export const MDR_MARKER_PREFIX = ' @comment';

export interface CodeBlockRange {
  start: number;
  end: number;
}

interface CommentMarkerRegion {
  rawStart: number;
  markerEnd: number;
  stripEnd: number;
  parsedComment: MdComment | null;
}

type CommentTransform =
  | { type: 'keep' }
  | { type: 'remove' }
  | { type: 'replace'; comment: MdComment };

export function getCodeBlockRanges(rawMarkdown: string): CodeBlockRange[] {
  const codeBlockRanges: CodeBlockRange[] = [];
  const fenceRegex = /^ {0,3}(`{3,}|~{3,}).*$/gm;
  let fenceMatch: RegExpExecArray | null;
  let openFence: { marker: string; start: number } | null = null;
  // A fence line inside frontmatter is YAML or TOML content (a block scalar
  // holding a code sample, say), not a real fence. Counting it opens a range
  // that the next real fence in the document closes, which mis-pairs every
  // fence after it: text between them is treated as code, and the block that
  // actually is code is not. Both insertComment and collectCommentRegions read
  // these ranges, so a mismatch there loses comments silently rather than
  // noisily. See the "fence line inside frontmatter" tests.
  const frontmatter = getFrontmatterRange(rawMarkdown);

  while ((fenceMatch = fenceRegex.exec(rawMarkdown)) !== null) {
    if (
      frontmatter &&
      fenceMatch.index >= frontmatter.start &&
      fenceMatch.index < frontmatter.end
    ) {
      continue;
    }
    const marker = fenceMatch[1];
    if (!openFence) {
      openFence = { marker: marker[0].repeat(marker.length), start: fenceMatch.index };
    } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length) {
      codeBlockRanges.push({
        start: openFence.start,
        end: fenceMatch.index + fenceMatch[0].length,
      });
      openFence = null;
    }
  }

  // A fence with no closer is not a range here. Every renderer runs it to the
  // end of its container, and placement learns that from the parser
  // (getParsedCode), which knows where the container ends; detection keeps
  // pairing fences exactly as it always has, since teaching it a container
  // existing documents never counted is what silently loses comments.
  return codeBlockRanges;
}

/**
 * Range of the document's leading YAML/TOML frontmatter block, fences
 * included, extending through the newline after the closing fence. Returns
 * null when there is none.
 *
 * Frontmatter is only frontmatter at offset 0. A `---` further down is a
 * thematic break and a `+++` is ordinary text, so this deliberately anchors
 * to the start of the string.
 */
export function createFrontmatterRegex(flags = ''): RegExp {
  // One definition, because two consumers drifting is how the raw view ended
  // up recognising only `---` while the renderer had learned `+++`. No `m`
  // flag ever: `^` must anchor to the start of the document.
  return new RegExp(String.raw`^(---|\+\+\+)[ \t]*\r?\n[\s\S]*?\r?\n\1[ \t]*(?:\r?\n|$)`, flags);
}

export function getFrontmatterRange(markdown: string): CodeBlockRange | null {
  const match = createFrontmatterRegex().exec(markdown);
  if (!match) return null;
  return { start: 0, end: match[0].length };
}

/**
 * Ranges of ordinary HTML comments. A marker cannot nest inside one: the
 * first `-->` closes the outer comment, so everything after it becomes
 * visible text in other renderers even though mdr itself round-trips fine.
 *
 * Callers pass clean markdown, where well-formed `@comment` markers are
 * already stripped. A malformed marker survives stripping and is matched
 * here as an ordinary comment, which is what we want: nothing should be
 * inserted inside it either.
 */
function getHtmlCommentRanges(
  markdown: string,
  nonHtmlRegions: CodeBlockRange[] = [],
): CodeBlockRange[] {
  const ranges: CodeBlockRange[] = [];
  let from = 0;
  while (from < markdown.length) {
    const start = markdown.indexOf('<!--', from);
    if (start === -1) break;
    // Regions where `<!--` is not an HTML comment: a fenced block, where it is
    // sample text, and frontmatter, which is YAML or TOML. Treating a stray
    // `<!--` in a YAML value as a comment would extend a protected range from
    // inside the frontmatter to EOF, and the pass below would then drag the
    // marker back INTO the frontmatter, undoing the very protection the
    // frontmatter pass just applied.
    if (isInsideCodeBlock(start, nonHtmlRegions)) {
      from = start + 4;
      continue;
    }
    const closer = markdown.indexOf('-->', start + 4);
    // An unclosed comment runs to the end of the document, because that is how
    // every HTML parser reads it. Treating it as unprotected would let a
    // marker land inside, and the marker's own `-->` would then close the
    // outer comment early and expose the remainder as visible text: exactly
    // the corruption the closed-comment case exists to prevent.
    const end = closer === -1 ? markdown.length : closer + 3;
    ranges.push({ start, end });
    from = end;
  }
  return ranges;
}

export function isInsideCodeBlock(offset: number, codeBlockRanges: CodeBlockRange[]): boolean {
  for (const range of codeBlockRanges) {
    if (offset >= range.start && offset < range.end) return true;
  }
  return false;
}

// The renderer's own parse (src/markdown/pipeline.ts), minus the plugins that
// cannot change where a code span or an emphasis delimiter is.
const rendererParser = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml', 'toml'])
  .use(remarkGfm);

/**
 * Whether a comment marker put at the end of `markdown` would be markup there, and
 * not text of a container that runs on to the end (code, an HTML comment).
 */
export function takesMarkerAtEnd(markdown: string): boolean {
  const probe = '<!-- x -->';
  // The parser drops a leading BOM, and its offsets count without it.
  const text = markdown.replace(/^\uFEFF/, '');
  let found = false;
  visit(rendererParser.parse(text + probe), 'html', (node) => {
    if (node.value === probe && node.position?.start.offset === text.length) found = true;
  });
  return found;
}

/** A code block as the renderer parses it, and where a marker for it goes. */
interface ParsedCodeBlock extends CodeBlockRange {
  /**
   * Start of the line where the top-level block holding this code begins: the
   * code block itself at the top level, or the whole list or blockquote it
   * sits in. A marker line there cannot split the container, where one right
   * before a nested fence would (#30) and one before a single list item would
   * restart the list's numbering.
   */
  target: number;
}

/** A code span as the renderer parses it. */
interface ParsedInlineCode extends CodeBlockRange {
  /**
   * The span sits in a table cell, where GFM unescapes `\|` to `|` even inside
   * code (the cell's pipes are split before the span is parsed).
   */
  inTable: boolean;
}

/** What placement and detection need from one parse of a text. */
interface ParsedCode {
  inline: ParsedInlineCode[];
  blocks: ParsedCodeBlock[];
  /** Every top-level block, from the start of its first line to its end. */
  topLevel: (CodeBlockRange & { heading: boolean })[];
}

const NO_CODE: ParsedCode = { inline: [], blocks: [], topLevel: [] };
const NO_MARKS: ReadonlySet<number> = new Set();

/** Everything read off one parse of a text. */
interface ParsedText {
  code: ParsedCode;
  /**
   * Offsets of syntax the renderer does not show: the delimiters of emphasis,
   * strong emphasis and strikethrough, the characters of a thematic break,
   * the marker that opens a list item (with its padding and task checkbox), a
   * blockquote or a heading, and the hashes that close a heading. Every other
   * `*`, `_` and `~` is text.
   */
  formattingMarks: ReadonlySet<number>;
  /**
   * Links a marker anywhere inside would break (#562): web and email addresses,
   * bare or in angle brackets, and `[label]` or `[label][]`, whose label also
   * names where they go. A marker in the words of any other link does no harm.
   */
  wholeLinks: CodeBlockRange[];
}

// A few recent results, keyed by the text. A batch of agent comments inserts
// into the same clean text over and over, and one change is parsed by several
// callers, so the parse (tens of ms on a large spec) runs once, not per call.
// Sized for several open tabs: the tab badges re-parse every tab on each change.
// Only document-sized texts are kept: stripping an anchor that holds a
// backtick parses it too, and a run of those would otherwise evict the
// documents, whose parse is the expensive one. Short texts parse in no time.
const parsedTextCache = new Map<string, ParsedText>();
const PARSED_TEXT_CACHE_SIZE = 16;
/** Texts shorter than this are anchors, not documents, and are not memoized. */
const DOCUMENT_MEMO_MIN_LENGTH = 1024;
// The one short text parsed last. Stripping one asks for its code spans, its
// code blocks and its emphasis in turn, and each would otherwise parse it again.
let lastShortParse: { text: string; parsed: ParsedText } | null = null;

/**
 * Code spans and code blocks, taken from the parser the renderer uses rather
 * than scanners of our own (#123, #136). Code spans interact with nearly
 * everything inline: HTML tags and autolinks outrank them, they end at block
 * boundaries, and a backslash cannot escape their closer. Code blocks nest in
 * blockquotes and list items, and indented code has no fence at all; the
 * fence regex misses each of those. This is not the #30 rewrite: #30 read
 * BLOCK containers off node boundaries to decide where detection looks; here
 * the parse only tells placement where not to write, and detection keeps its
 * regex, since teaching it containers existing documents never counted would
 * make their markers vanish.
 *
 * Skipped when the text has nothing that could be code (no backtick, no tilde
 * fence, no run of four spaces or a tab), which is most documents. That gate
 * also keeps placement from snapping to the top-level blocks of a document
 * without code, so a text parsed only for its formatting marks still reports
 * no code here.
 */
function getParsedCode(markdown: string): ParsedCode {
  // Any run of four spaces or a tab, not just at a line start: indented code
  // also sits after a blockquote's "> " or a list marker.
  if (!/`|~~~| {4}|\t/.test(markdown)) return NO_CODE;
  return getParsedText(markdown).code;
}

/**
 * The run of hashes that closes the heading starting at `at`, with the spaces
 * around it (#203), or null when it has none or is the underlined kind. Read
 * off the line: a bare address in a heading has no position in the parse, so
 * where the text ends can't be told from the heading's children.
 */
function closingHashes(md: string, at: number): CodeBlockRange | null {
  let open = at;
  while (md[open] === '#') open++;
  const level = open - at;
  if (level === 0 || level > 6 || !/[ \t]/.test(md[open] ?? '')) return null;
  const isSpace = (c: string) => c === ' ' || c === '\t';
  let end = open;
  while (end < md.length && md[end] !== '\n' && md[end] !== '\r') end++;
  let start = end;
  while (isSpace(md[start - 1])) start--;
  const last = start;
  while (md[start - 1] === '#') start--;
  if (start === last || start <= open || !isSpace(md[start - 1])) return null;
  while (start > open && isSpace(md[start - 1])) start--;
  return { start, end };
}

/**
 * The syntax characters the renderer does not show (#198, #200). Emphasis and
 * strikethrough pair delimiter runs across a whole paragraph, by flanking, the
 * rule of three, and around code spans and link labels, so a character on its
 * own cannot say whether it is a delimiter. Only a paired one disappears from
 * the rendered text: a glob like `hosts/*`, a stray `modify_` or a lone `~~`
 * shows as written. A list item can also open with another list marker, a
 * quote or a heading on the same line (`1. - step`), which the line-start
 * branches of the scanner do not see.
 */
// A list marker the scanner's line-start branches do not strip: one followed
// by a tab, a line break, or another marker, quote or heading on the same
// line, and the `1)` form. Plain bulleted lists do not match, so a document
// without `*`, `_` or `~` that has only those skips the parse.
const LIST_SYNTAX_SCANNER_MISSES =
  /^\uFEFF?[ \t>]*(?:(?:[-+]|\d{1,9}[.)])(?:\t|[ \t]*$|[ \t]+(?:[-*+>#]|\d{1,9}[.)]))|\d{1,9}\))/m;

// A line that may be a heading closed with hashes (`# Title ##`), which the
// scanner's heading branch does not strip either.
const MAYBE_CLOSED_HEADING = /[ \t]#+[ \t]*$/m;

function getFormattingMarks(markdown: string): ReadonlySet<number> {
  if (
    !/[*_~]/.test(markdown) &&
    !LIST_SYNTAX_SCANNER_MISSES.test(markdown) &&
    !MAYBE_CLOSED_HEADING.test(markdown)
  ) {
    return NO_MARKS;
  }
  return getParsedText(markdown).formattingMarks;
}

function getParsedText(markdown: string): ParsedText {
  const cached =
    lastShortParse?.text === markdown ? lastShortParse.parsed : parsedTextCache.get(markdown);
  if (cached) return cached;
  const code: ParsedCode = { inline: [], blocks: [], topLevel: [] };
  const formattingMarks = new Set<number>();
  const wholeLinks: CodeBlockRange[] = [];
  // micromark drops a leading byte-order mark and counts offsets without it,
  // as src/markdown/pipeline.ts also corrects for. Nothing may be placed
  // before the mark, so a line start is never earlier than it.
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  // Marks the characters in [from, to) that `keep` accepts, in parser offsets.
  const markRun = (from: number, to: number, keep: (c: string) => boolean) => {
    for (let k = from + bom; k < to + bom; k++) {
      if (keep(markdown[k])) formattingMarks.add(k);
    }
  };
  const isEmphasisChar = (c: string) => c === '*' || c === '_';
  const tree = rendererParser.parse(markdown);
  for (const top of tree.children) {
    const topStart = top.position?.start.offset;
    const topEnd = top.position?.end.offset;
    if (topStart === undefined || topEnd === undefined) continue;
    const lineStart = Math.max(bom, markdown.lastIndexOf('\n', topStart + bom - 1) + 1);
    code.topLevel.push({ start: lineStart, end: topEnd + bom, heading: top.type === 'heading' });
    // Tables do not nest and the walk is pre-order, so a table is seen before
    // every span inside it.
    let tableEnd = -1;
    visit(top, (node) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      if (node.type === 'table') tableEnd = end;
      if (node.type === 'inlineCode') {
        code.inline.push({ start: start + bom, end: end + bom, inTable: start < tableEnd });
      }
      if (node.type === 'code') {
        code.blocks.push({ start: start + bom, end: end + bom, target: lineStart });
      }
      if (
        (node.type === 'link' && markdown[start + bom] !== '[') ||
        (node.type === 'linkReference' && node.referenceType !== 'full')
      ) {
        wholeLinks.push({ start: start + bom, end: end + bom });
      }
      if (node.type === 'thematicBreak') markRun(start, end, isEmphasisChar);
      if (
        (node.type === 'listItem' || node.type === 'blockquote' || node.type === 'heading') &&
        node.children.length > 0
      ) {
        // The marker, its padding and a list item's task checkbox come before
        // the first child. A line break there stays: the text is on the next line.
        const first = node.children[0].position?.start.offset;
        if (first !== undefined) markRun(start, first, (c) => c !== '\n');
      }
      if (node.type === 'heading') {
        const closing = closingHashes(markdown, start + bom);
        if (closing) markRun(closing.start - bom, closing.end - bom, () => true);
      }
      if (
        (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') &&
        node.children.length > 0
      ) {
        // The delimiters are what lies between the node's edges and its
        // content's: one or two characters on each side.
        const first = node.children[0].position?.start.offset;
        const last = node.children[node.children.length - 1].position?.end.offset;
        if (first === undefined || last === undefined) return;
        const isDelimiter = node.type === 'delete' ? (c: string) => c === '~' : isEmphasisChar;
        markRun(start, first, isDelimiter);
        markRun(last, end, isDelimiter);
      }
    });
  }
  const parsed: ParsedText = { code, formattingMarks, wholeLinks };
  if (markdown.length < DOCUMENT_MEMO_MIN_LENGTH) {
    lastShortParse = { text: markdown, parsed };
    return parsed;
  }
  if (parsedTextCache.size >= PARSED_TEXT_CACHE_SIZE) {
    parsedTextCache.delete(parsedTextCache.keys().next().value as string);
  }
  parsedTextCache.set(markdown, parsed);
  return parsed;
}

/**
 * Whether an own-line marker at `offset` sits at the start of a top-level
 * block holding code, or a line the fence regex takes for a fence: exactly
 * where placement moves a marker for code it could not write into (#136).
 * The text after such a marker is the list's first item or a paragraph above
 * the code, not the anchor, so recovering from it re-pointed comments on
 * edited code at unrelated prose. Own-line markers elsewhere (an agent that
 * restructured the text around one) still recover.
 */
function sitsBeforeMovedCode(cleanMarkdown: string, offset: number): boolean {
  const { topLevel, blocks } = getParsedCode(cleanMarkdown);
  const block = topLevel.find((b) => offset >= b.start && offset < b.end);
  if (!block) return false;
  return (
    blocks.some((c) => c.start >= block.start && c.start < block.end) ||
    getCodeBlockRanges(cleanMarkdown).some((r) => r.start >= block.start && r.start < block.end)
  );
}

/** Inline code spans (#123); see getParsedCode. */
function getInlineCodeRanges(markdown: string): ParsedInlineCode[] {
  return getParsedCode(markdown).inline;
}

/**
 * Whether a line of `text` starts at `offset`. Right after a leading byte-order
 * mark is the start of the first line too: placement puts an own-line marker
 * there rather than ahead of the mark.
 */
export function isLineStart(text: string, offset: number): boolean {
  return (
    offset === 0 || text[offset - 1] === '\n' || (offset === 1 && text.charCodeAt(0) === 0xfeff)
  );
}

function getStandaloneStripEnd(
  rawMarkdown: string,
  markerStart: number,
  markerEnd: number,
): number {
  if (!isLineStart(rawMarkdown, markerStart)) return markerEnd;
  // A CRLF document's own-line marker ends in \r\n (placement writes the
  // document's own line ending), and both characters go with the marker.
  if (rawMarkdown.startsWith('\r\n', markerEnd)) return markerEnd + 2;
  return rawMarkdown[markerEnd] === '\n' ? markerEnd + 1 : markerEnd;
}

/**
 * Replies come from whatever wrote the file, so a hand-edit or a confused
 * agent can leave one with no author or text. Every render path assumes those
 * are strings (author colors hash them, bylines print them), so drop the
 * malformed ones at the parse boundary instead of letting one bad reply take
 * down a card. Warns for the same reason a malformed marker does: the loss
 * should be visible. A dropped reply survives in the file until something
 * rewrites that marker, at which point it is gone for good.
 */
function validReplies(replies: unknown[], commentId: string): CommentReply[] {
  const kept: CommentReply[] = [];
  for (const reply of replies) {
    const candidate = reply as CommentReply | null;
    if (
      candidate !== null &&
      typeof candidate === 'object' &&
      typeof candidate.id === 'string' &&
      typeof candidate.text === 'string' &&
      typeof candidate.author === 'string'
    ) {
      kept.push(candidate);
    } else {
      console.warn(
        `[comment-parser] dropping malformed reply on comment ${commentId}; id, text and author must all be strings`,
        reply,
      );
    }
  }
  return kept;
}

function collectCommentRegions(
  rawMarkdown: string,
  { warn = true }: { warn?: boolean } = {},
): CommentMarkerRegion[] {
  const fencedRanges = getCodeBlockRanges(rawMarkdown);
  const found: (CommentMarkerRegion & { parseError: unknown })[] = [];
  const regex = new RegExp(COMMENT_PATTERN);
  let match: RegExpExecArray | null;

  while ((match = regex.exec(rawMarkdown)) !== null) {
    if (isInsideCodeBlock(match.index, fencedRanges)) continue;

    let parsedComment: MdComment | null = null;
    let parseError: unknown = null;
    try {
      const data = JSON.parse(match[1]) as MdComment;
      if (
        typeof data.id === 'string' &&
        typeof data.anchor === 'string' &&
        typeof data.text === 'string' &&
        typeof data.author === 'string' &&
        (!data.replies || Array.isArray(data.replies))
      ) {
        parsedComment = data.replies
          ? { ...data, replies: validReplies(data.replies, data.id) }
          : data;
      }
    } catch (err) {
      parseError = err;
    }

    // A match that fails to parse and holds another marker's start is an
    // unclosed example, like `<!-- @comment{` in a doc, that the lazy match ran
    // on through the next real marker's `} -->`. Leave the example as text and
    // look again from just inside it, or the real comment vanishes with it.
    if (parsedComment === null && match[0].indexOf('<!-- @comment{', 1) !== -1) {
      regex.lastIndex = match.index + 1;
      continue;
    }

    const markerEnd = match.index + match[0].length;
    found.push({
      rawStart: match.index,
      markerEnd,
      stripEnd: getStandaloneStripEnd(rawMarkdown, match.index, markerEnd),
      parsedComment,
      parseError,
    });
  }

  // Inside inline code, only a complete marker is one of mdr's own (#123).
  // Anything else marker-shaped there is someone writing about the format,
  // like `<!-- @comment{"id":"x","anchor":"y"} -->` in a README, and stays
  // literal: stripping it would leave empty backticks, and cleanup would
  // delete it from the file. mdr used to write complete markers inside code
  // spans, and those still parse wherever they are.
  const literal = findLiteralMarkers(rawMarkdown, found);

  const regions: CommentMarkerRegion[] = [];
  for (const { parseError, ...region } of found) {
    if (literal.has(region.rawStart)) continue;
    // Malformed markers outside code are still considered removable, but
    // surface the parse failure so users notice when comment data is being
    // silently dropped (e.g. after a hand-edit corrupted the JSON).
    if (parseError !== null && warn) {
      console.warn(
        '[comment-parser] failed to parse comment marker JSON; marker will be treated as anonymous',
        parseError,
      );
    }
    regions.push(region);
  }
  return regions;
}

/**
 * Whether a marker could be inside a code span: that needs a backtick before
 * it and after it, in the same paragraph.
 */
function paragraphHasBacktick(rawMarkdown: string, r: CommentMarkerRegion): boolean {
  const blank = /\r?\n[ \t]*\r?\n/g;
  let paraStart = 0;
  let m: RegExpExecArray | null;
  while ((m = blank.exec(rawMarkdown)) !== null && m.index < r.rawStart)
    paraStart = blank.lastIndex;
  blank.lastIndex = r.markerEnd;
  const next = blank.exec(rawMarkdown);
  const paraEnd = next ? next.index : rawMarkdown.length;
  return (
    rawMarkdown.slice(paraStart, r.rawStart).includes('`') &&
    rawMarkdown.slice(r.markerEnd, paraEnd).includes('`')
  );
}

/**
 * Raw offsets of the incomplete markers that sit inside inline code. Asked of
 * the text the renderer sees: the complete markers are stripped first, as
 * cleanMarkdown strips them, and the parse runs only when an incomplete marker
 * exists at all, so a document without one pays nothing.
 */
function findLiteralMarkers(rawMarkdown: string, found: CommentMarkerRegion[]): Set<number> {
  const literal = new Set<number>();
  // A corrupted marker in plain prose can't be in a code span, so it never
  // costs a parse.
  const candidates = found.filter(
    (r) => r.parsedComment === null && paragraphHasBacktick(rawMarkdown, r),
  );
  if (candidates.length === 0) return literal;
  let view = '';
  let last = 0;
  const incomplete: { rawStart: number; viewStart: number }[] = [];
  for (const r of found) {
    view += rawMarkdown.slice(last, r.rawStart);
    if (r.parsedComment === null) {
      if (candidates.includes(r)) incomplete.push({ rawStart: r.rawStart, viewStart: view.length });
      last = r.rawStart;
    } else {
      last = r.stripEnd;
    }
  }
  view += rawMarkdown.slice(last);
  const spans = getInlineCodeRanges(view);
  for (const { rawStart, viewStart } of incomplete) {
    if (isInsideCodeBlock(viewStart, spans)) literal.add(rawStart);
  }
  return literal;
}

/**
 * Where the markers are, as parseComments reads them: mdr's own markers,
 * malformed ones included, but not marker-shaped text inside a code span that
 * isn't a complete marker (#123). Views that style or strip markers use this
 * rather than the bare regex, so they agree with the parser about what is one.
 */
export function getCommentMarkerRanges(rawMarkdown: string): { start: number; end: number }[] {
  // Quiet: views call this on every keystroke, and parseComments already
  // reports a malformed marker once per change.
  return collectCommentRegions(rawMarkdown, { warn: false }).map((r) => ({
    start: r.rawStart,
    end: r.markerEnd,
  }));
}

/**
 * What parseComments takes out to make `cleanMarkdown`, in order: each marker,
 * with its line break when it stands on a line of its own.
 */
export function getStrippedMarkerRanges(rawMarkdown: string): { start: number; end: number }[] {
  return collectCommentRegions(rawMarkdown, { warn: false }).map((r) => ({
    start: r.rawStart,
    end: r.stripEnd,
  }));
}

/**
 * Where a position in the raw document lands in the marker-free text that
 * parseComments returns as `cleanMarkdown` (and that the rendered blocks'
 * `data-src-*` spans index). A position inside a stripped marker lands where
 * the marker was.
 */
export function rawToCleanOffset(rawMarkdown: string, rawOffset: number): number {
  let shift = 0;
  for (const region of collectCommentRegions(rawMarkdown, { warn: false })) {
    if (rawOffset < region.rawStart) break;
    if (rawOffset < region.stripEnd) return region.rawStart - shift;
    shift += region.stripEnd - region.rawStart;
  }
  return rawOffset - shift;
}

export function transformCommentMarkers(
  rawMarkdown: string,
  transform: (comment: MdComment | null) => CommentTransform,
): string {
  const regions = collectCommentRegions(rawMarkdown);
  if (regions.length === 0) return rawMarkdown;

  let nextRaw = '';
  let lastEnd = 0;

  for (const region of regions) {
    nextRaw += rawMarkdown.slice(lastEnd, region.rawStart);
    const action = transform(region.parsedComment);

    if (action.type === 'keep') {
      nextRaw += rawMarkdown.slice(region.rawStart, region.markerEnd);
      lastEnd = region.markerEnd;
      continue;
    }

    if (action.type === 'replace') {
      nextRaw += serializeComment(action.comment);
      lastEnd = region.markerEnd;
      continue;
    }

    lastEnd = region.stripEnd;
  }

  nextRaw += rawMarkdown.slice(lastEnd);
  return nextRaw;
}

export function parseComments(rawMarkdown: string): ParseResult {
  const comments: MdComment[] = [];
  const strippedRegions: {
    rawStart: number;
    rawEnd: number;
    parsed: boolean;
    /** A standalone marker takes its own trailing newline with it, so the
     * anchor on the next line ends up flush against the marker's offset.
     * Recovery needs to know, or it cannot tell that layout apart from an
     * inline marker whose anchor really is one line down. */
    consumedNewline: boolean;
  }[] = [];

  for (const region of collectCommentRegions(rawMarkdown)) {
    if (region.parsedComment) {
      comments.push(region.parsedComment);
    }
    strippedRegions.push({
      rawStart: region.rawStart,
      rawEnd: region.stripEnd,
      parsed: region.parsedComment !== null,
      consumedNewline: region.stripEnd > region.markerEnd,
    });
  }

  // Build clean markdown by stripping comment markers
  let cleanMarkdown = '';
  let lastEnd = 0;
  for (const region of strippedRegions) {
    cleanMarkdown += rawMarkdown.slice(lastEnd, region.rawStart);
    lastEnd = region.rawEnd;
  }
  cleanMarkdown += rawMarkdown.slice(lastEnd);

  // Compute each comment's cleanOffset — the position in clean markdown
  // where the marker was. Since markers are placed BEFORE the anchor text,
  // this is the start of the anchor text in the clean content.
  let cumShift = 0;
  let commentIdx = 0;
  // The marker's own position, kept separately because the fuzzy re-match below
  // moves cleanOffset to a GUESS at where the anchor region went. Recovery
  // needs the position the marker actually occupies, which is exact.
  // By comment, not by id: text copied with its marker has the same id twice.
  const markerOffsets = new Map<MdComment, { offset: number; newlineBudget: number }>();
  for (let i = 0; i < strippedRegions.length; i++) {
    const region = strippedRegions[i];
    const cleanPos = region.rawStart - cumShift;
    if (region.parsed && comments[commentIdx]) {
      comments[commentIdx].cleanOffset = cleanPos;
      markerOffsets.set(comments[commentIdx], {
        offset: cleanPos,
        newlineBudget: region.consumedNewline ? 0 : 1,
      });
      commentIdx++;
    }
    cumShift += region.rawEnd - region.rawStart;
  }

  // Fuzzy re-matching: for comments whose anchor is no longer found at their
  // cleanOffset, use contextBefore/contextAfter to locate the new position.
  for (const comment of comments) {
    if (comment.cleanOffset === undefined) continue;
    // Check if anchor is found at its expected position
    const atOffset = cleanMarkdown.slice(
      comment.cleanOffset,
      comment.cleanOffset + comment.anchor.length,
    );
    if (atOffset === comment.anchor) continue; // exact match — no need to re-match
    // Also check if anchor exists anywhere
    if (cleanMarkdown.includes(comment.anchor)) continue;
    // Anchor is missing — try fuzzy re-match using context
    if (!comment.contextBefore && !comment.contextAfter) continue;
    const newOffset = fuzzyReMatch(cleanMarkdown, comment);
    if (newOffset !== null) {
      comment.cleanOffset = newOffset;
    }
  }

  // Anchor recovery. A marker is written immediately before the text it
  // anchors to, so when an edit rewrites that text but leaves the marker in
  // place, the marker's own position still points at whatever replaced it.
  // Recovering from position keeps the comment attached through a rewrite
  // that would otherwise detach it, and the card badges the recovery so the
  // reviewer can confirm it rather than trusting it silently.
  //
  // Recovery reads markerOffsets, never the possibly-relocated cleanOffset.
  // The fuzzy re-match above can rewind an offset by the OLD anchor's length
  // (its contextAfter-only fallback), which a rewrite is exactly what
  // invalidates — following it lands mid-word in the preceding paragraph.
  //
  // The stripped document is built lazily: documents with no stale anchors —
  // the overwhelming majority — never pay for it.
  // insertComment relocates a marker out of every container that cannot hold
  // one, which breaks the "immediately before its anchor" contract recovery
  // runs on. Frontmatter is the case position alone cannot detect: it is the
  // one container the marker TRAILS (frontmatter is only recognized at offset
  // 0, so there is nowhere above it to go), leaving the marker parked on the
  // closing fence with its anchor behind it and the document's first heading
  // ahead. Recovering there silently re-points a comment about a frontmatter
  // field at the page title. The other two containers are refused by
  // NON_PROSE_LINE, which the fence and HTML-comment layouts both trip.
  const frontmatterEnd = getFrontmatterRange(cleanMarkdown)?.end;

  let plainDoc: StrippedText | null = null;
  let mermaidDoc: string | null = null;
  const copiesOf = new Map<string, CodeBlockRange[]>();
  const resolves = (anchor: string) =>
    anchorResolves(
      anchor,
      (plainDoc ??= stripInlineFormatting(cleanMarkdown)).plain,
      (mermaidDoc ??= extractMermaidText(cleanMarkdown)),
    );
  for (const comment of comments) {
    const marker = markerOffsets.get(comment);
    if (marker === undefined) continue;
    // Where nearly every anchor is, told without parsing the document. In the
    // source here is not on the page here for a quote of `Title ##` (#203), nor
    // for one in a link's address or title.
    const sourceIsPage = !MAYBE_CLOSED_HEADING.test(comment.anchor);
    const ownLine = marker.newlineBudget === 0;
    // One on words in the frontmatter is behind it, and what it stands in front
    // of can open with the same words.
    const parked =
      ownLine &&
      marker.offset === frontmatterEnd &&
      cleanMarkdown.slice(0, frontmatterEnd).includes(comment.anchor);
    // In front of a list or a quote with code in it, one is on words of the code (#136).
    const onCode = () => ownLine && !parked && sitsBeforeMovedCode(cleanMarkdown, marker.offset);
    if (
      !parked &&
      sourceIsPage &&
      cleanMarkdown.startsWith(comment.anchor, marker.offset) &&
      !(ownLine && copiedInCode(cleanMarkdown, comment.anchor, marker.offset))
    ) {
      comment.wordsAt = marker.offset;
      continue;
    }
    let lines = linesAtMarker(cleanMarkdown, marker.offset);
    // Placement puts a marker in front of its words, and saves what is around
    // them. Only one written by hand can be behind them.
    const byHand = !comment.contextBefore && !comment.contextAfter;
    const findWords = (reach: CodeBlockRange & { ahead: number }) => {
      plainDoc ??= stripInlineFormatting(cleanMarkdown);
      let copies = copiesOf.get(comment.anchor);
      if (!copies) {
        copies = findAnchorCopies(plainDoc.plain, comment.anchor);
        copiesOf.set(comment.anchor, copies);
      }
      const found = whereWordsAre(
        cleanMarkdown,
        comment,
        { offset: marker.offset, ownLine, parked },
        reach,
        plainDoc,
        copies,
      );
      return { ...found, at: found.copy && plainDoc.toCleanOffset(found.copy.start) };
    };
    const from = byHand ? lines.start : marker.offset;
    const at = sourceIsPage && !parked ? cleanMarkdown.indexOf(comment.anchor, from) : -1;
    if (
      at !== -1 &&
      at <= lines.end &&
      !IN_LINK_TARGET.test(cleanMarkdown.slice(lines.start, at))
    ) {
      const code = onCode();
      if (!code && at >= marker.offset && !lettersOf(cleanMarkdown.slice(marker.offset, at))) {
        comment.wordsAt = at;
      } else {
        const block = code && blocksAtMarker(cleanMarkdown, marker.offset, false);
        const found = findWords({ ...(block || lines), ahead: from });
        if (found.here && found.at !== undefined) comment.wordsAt = found.at;
      }
      continue;
    }
    if (!resolves(comment.anchor)) {
      comment.anchorStale = true;
      continue;
    }
    // It may be under its words.
    if (ownLine && marker.offset > 0) {
      lines = { start: linesAtMarker(cleanMarkdown, marker.offset - 1).start, end: lines.end };
    }
    // On its own line, or before the bullet, hashes or pipe that open one.
    const inFront =
      ownLine ||
      (marker.offset === lines.start &&
        OPENS_BLOCK.test(cleanMarkdown.slice(lines.start, lines.end)));
    const reach =
      (inFront && blocksAtMarker(cleanMarkdown, marker.offset, marker.offset === frontmatterEnd)) ||
      lines;
    // Placement does put the one of frontmatter behind it.
    const ahead = byHand || marker.offset === frontmatterEnd ? reach.start : marker.offset;
    const found = findWords({ ...reach, ahead });
    // Told once, here, so every view shows the comment on the same copy (#543).
    if (found.at !== undefined) {
      comment.wordsAt = found.at;
      // Not where the re-match above guessed: it only knows words found in the
      // source as they are, not those over bold text or a link.
      comment.cleanOffset = marker.offset;
    } else if (!found.here) {
      comment.anchorStale = true;
      comment.anchorElsewhere = true;
      // Not where the re-match above may have guessed it to be.
      comment.cleanOffset = marker.offset;
    }
  }

  // Anchors that still resolve belong to the comments holding them. A stale
  // marker sitting just before one of them must not recover onto it: that text
  // has an owner. Comments clustered on the SAME rewritten block are
  // unaffected, since none of their anchors resolves any more.
  const liveAnchors = new Set(comments.filter((c) => !c.anchorStale).map((c) => c.anchor));
  for (const comment of comments) {
    const marker = markerOffsets.get(comment);
    if (marker === undefined || !comment.anchorStale) continue;
    // A quote of `Title ##` out of `# Title ##` is in the source and nowhere on
    // the page (#203): it is read as the page shows it.
    const quotedAt = cleanMarkdown.indexOf(comment.anchor, marker.offset);
    const quoted =
      quotedAt !== -1 &&
      !comment.anchorElsewhere &&
      stripRangeInDocument(cleanMarkdown, quotedAt, quotedAt + comment.anchor.length).trim();
    const recovered =
      quoted ||
      (marker.offset === frontmatterEnd ||
      (marker.newlineBudget === 0 && sitsBeforeMovedCode(cleanMarkdown, marker.offset))
        ? null
        : recoverAnchorAtOffset(cleanMarkdown, marker.offset, marker.newlineBudget));
    // A candidate that cannot be located is worse than none: it would suppress
    // the orphan badge (recoveredAnchor short-circuits detectMissingAnchors)
    // while the viewer highlights nothing, leaving the comment both unmarked
    // and unflagged. Validate through the same matcher every other anchor uses.
    if (
      recovered !== null &&
      recovered !== comment.anchor &&
      (quoted || !liveAnchors.has(recovered)) &&
      resolves(recovered)
    ) {
      comment.recoveredAnchor = recovered;
      // Point the offset back at the marker. The fuzzy re-match above aimed it
      // at where it guessed the OLD anchor went, and that anchor is gone by
      // definition here — leaving the guess in place feeds a stale hint to the
      // viewer's occurrence picker and to moveComment when the reviewer clicks
      // "Keep this anchor", which picks the wrong copy of repeated text.
      comment.cleanOffset = marker.offset;
    }
  }

  // Offset mapping: clean position → raw position
  function cleanToRawOffset(cleanOffset: number): number {
    let shift = 0;
    for (const region of strippedRegions) {
      const regionCleanStart = region.rawStart - shift;
      if (cleanOffset < regionCleanStart) {
        return cleanOffset + shift;
      }
      shift += region.rawEnd - region.rawStart;
    }
    return cleanOffset + shift;
  }

  return { cleanMarkdown, comments, cleanToRawOffset };
}

/** Whether the list or quote that opens with `words` at `offset`, its own bullet or
 *  arrow included, has them in its code as well. */
function copiedInCode(cleanMarkdown: string, words: string, offset: number): boolean {
  // Before anything that takes a parse: hardly any anchor has a bullet.
  if (!/^[ \t]*(?:[-*+>]|\d{1,9}[.)])/.test(words)) return false;
  const { topLevel, blocks } = getParsedCode(cleanMarkdown);
  const block = topLevel.find((b) => offset >= b.start && offset < b.end);
  return blocks.some(
    (c) =>
      !!block &&
      c.start > offset &&
      c.start < block.end &&
      cleanMarkdown.slice(c.start, c.end).includes(words),
  );
}

/** A line that opens a block of its own: a list item, a heading, a table row or a
 *  fence. */
const OPENS_BLOCK = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])(?:\s|$)|#{1,6}(?:\s|$)|\||```|~~~)/;
/** A heading is one line, whatever is right above or below it. */
const HEADING_LINE = /^[ \t>]*#{1,6}(?:\s|$)/;
/** Nothing on the line but quote arrows. */
const BLANK_LINE = /^[\s>]*$/;
/** The rule under a heading written on the line above it, or between two blocks. */
const RULE_LINE = /^[\s>]*(?:=+|-{2,})\s*$/;
/** A table's row, or the line under its head. Other rows may have no pipe in front. */
const isTableLine = (line: string) =>
  /^[ \t>]*\|/.test(line) || (/^[\s>|:-]+$/.test(line) && line.includes('|') && line.includes('-'));
const IN_LINK_TARGET = /\]\([^)]*$/;

/**
 * The paragraph, heading, list item or table row around a marker, read off the
 * lines: this runs for every comment on every parse.
 */
function linesAtMarker(md: string, offset: number): CodeBlockRange {
  const startOf = (at: number) => (at === 0 ? 0 : md.lastIndexOf('\n', at - 1) + 1);
  const endOf = (at: number) => {
    const next = md.indexOf('\n', at);
    return next === -1 ? md.length : next;
  };
  let start = startOf(offset);
  let end = endOf(offset);
  const line = { start, end };
  if (HEADING_LINE.test(md.slice(start, end))) return line;
  while (start > 0 && !OPENS_BLOCK.test(md.slice(start, endOf(start)))) {
    const from = startOf(start - 1);
    const above = md.slice(from, start - 1);
    if (isTableLine(above)) return line;
    if (BLANK_LINE.test(above) || HEADING_LINE.test(above) || RULE_LINE.test(above)) break;
    start = from;
  }
  // At the end of its line, a marker stands for the next one.
  let next = BLANK_LINE.test(md.slice(offset, end));
  while (end < md.length) {
    const below = md.slice(end + 1, endOf(end + 1));
    if (isTableLine(below) && !OPENS_BLOCK.test(below)) return line;
    if (BLANK_LINE.test(below) || RULE_LINE.test(below) || (OPENS_BLOCK.test(below) && !next))
      break;
    end = endOf(end + 1);
    if (HEADING_LINE.test(below)) break;
    next = false;
  }
  return { start, end };
}

/**
 * The part of the document a marker in front of a block stands for: that
 * top-level block, with the text right under it if it is a heading, and the
 * block before, since one written by hand may be under its text. Placement never
 * does that (sitsBeforeMovedCode). One that trails the frontmatter stands for
 * that as well. Null for a marker further on in a block, such as one before a
 * list's second item.
 */
function blocksAtMarker(
  cleanMarkdown: string,
  offset: number,
  trailsFrontmatter: boolean,
): CodeBlockRange | null {
  // Not getParsedCode, which has no blocks for a document without code.
  const { topLevel } = getParsedText(cleanMarkdown).code;
  const found = topLevel.findIndex((b) => b.end > offset);
  const next = found === -1 ? topLevel.length : found;
  const opens = topLevel[next]?.start ?? cleanMarkdown.length;
  if (opens < offset) return null;
  const byHand = !sitsBeforeMovedCode(cleanMarkdown, offset);
  return {
    start: trailsFrontmatter ? 0 : (topLevel[byHand ? next - 1 : next]?.start ?? 0),
    end: topLevel[topLevel[next]?.heading ? next + 1 : next]?.end ?? cleanMarkdown.length,
  };
}

/** How many letters and digits a copy far from the marker has to share with the
 *  comment's own text and surroundings to be that text, moved. */
const SAME_TEXT = 30;
/** Enough of the surroundings to say they are still there. */
const SAME_CONTEXT = 8;
/** Only what the page and the source agree on: they space and mark up the same
 *  words differently. */
const lettersOf = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Which copy of a comment's words is the comment's: one in the marker's `reach`
 * (`here`), or else one the words moved to. No copy and not `here` when the
 * document only has another copy of them (#350): a comment on text that was
 * rewritten stays with its marker rather than jump to such a copy. Text that was
 * moved without its marker is still followed: a copy that shares enough with
 * what the comment was on, unless the text around the marker says at least as
 * much that something else now stands where the words did.
 */
function whereWordsAre(
  cleanMarkdown: string,
  { anchor, contextBefore = '', contextAfter = '' }: MdComment,
  /** `parked`: behind the frontmatter, where the words may be. */
  { offset, ownLine, parked }: { offset: number; ownLine: boolean; parked: boolean },
  /** A copy before `ahead` is the comment's only with the text around it to say so. */
  reach: CodeBlockRange & { ahead: number },
  { plain, toPlainOffset }: StrippedText,
  /** Everywhere the anchor is in `plain`. */
  copies: CodeBlockRange[],
): { here: boolean; copy?: CodeBlockRange } {
  // On a diagram's labels, which the text of the page can't place.
  if (copies.length === 0) return { here: true };
  const before = [...lettersOf(contextBefore)].reverse().join('');
  const after = lettersOf(contextAfter);
  const lettersBefore = (at: number) =>
    [...lettersOf(plain.slice(Math.max(0, at - 4 * SAME_TEXT), at))].reverse().join('');
  const shared = (a: string, b: string) => {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };

  const lettersAfter = (from: number) => lettersOf(plain.slice(from, from + 4 * SAME_TEXT));
  /** How much around a copy is what was around the comment. */
  const sharedAround = (c: CodeBlockRange) =>
    before || after
      ? shared(before, lettersBefore(c.start)) + shared(after, lettersAfter(c.end))
      : 0;

  const [start, end, ahead] = [reach.start, reach.end, reach.ahead].map(toPlainOffset);
  const same = Math.min(SAME_CONTEXT, before.length + after.length);
  const isHere = (c: CodeBlockRange) =>
    c.end > start && c.start < end && (c.end > ahead || sharedAround(c) >= same);
  const marker = toPlainOffset(offset);
  /** The one with most of what was around the comment, and of those the nearest. */
  const likeliest = (some: CodeBlockRange[]) => {
    let copy = some[0];
    let around = -1;
    for (const c of some) {
      const n = sharedAround(c);
      const nearer = Math.abs(c.start - marker) < Math.abs(copy.start - marker);
      if (n > around || (n === around && nearer)) [copy, around] = [c, n];
    }
    return { copy, around };
  };
  const near = copies.filter(isHere);
  if (near.length > 0) {
    // In front of a block that holds code, it is on words of the code (#136).
    const code = ownLine && !parked && sitsBeforeMovedCode(cleanMarkdown, offset);
    if (code) {
      const blocks = getParsedCode(cleanMarkdown).blocks.map((b) => ({
        start: toPlainOffset(b.start),
        end: toPlainOffset(b.end),
      }));
      const inCode = near.filter((c) => blocks.some((b) => c.start >= b.start && c.start < b.end));
      if (inCode.length > 0) return { here: true, copy: likeliest(inCode).copy };
    }
    const atMarker = parked || code ? undefined : near.find((c) => c.start === marker);
    return { here: true, copy: atMarker ?? likeliest(near).copy };
  }
  const labels = extractMermaidText(cleanMarkdown.slice(reach.start, reach.end));
  if (anchorResolves(anchor, '', labels)) return { here: true };

  const { copy, around } = likeliest(copies);
  if (before || after) {
    const lead = shared(before, lettersBefore(marker));
    const inReach = lettersOf(plain.slice(marker, end));
    const rest = inReach + lettersAfter(end);
    const until = after ? rest.indexOf(after.slice(0, SAME_CONTEXT)) : inReach.length;
    const replaced =
      until > 0 && until <= inReach.length && lead >= Math.min(SAME_CONTEXT, before.length);
    // One side alone can look the same by chance.
    const bothSides = Math.min(before.length, after.length) >= SAME_CONTEXT;
    if (replaced && (bothSides || lead + shared(after, rest.slice(until)) >= around))
      return { here: false };
  }
  return { here: false, copy: lettersOf(anchor).length + around < SAME_TEXT ? undefined : copy };
}

/**
 * Fuzzy re-match: use contextBefore and contextAfter to find where a comment's
 * anchor region now sits in the clean markdown, even if the anchor text has been rewritten.
 * Returns the new cleanOffset or null if not found.
 */
function fuzzyReMatch(cleanMarkdown: string, comment: MdComment): number | null {
  const { contextBefore, contextAfter } = comment;

  // Try matching with both context strings
  if (contextBefore && contextAfter) {
    const beforeIdx = cleanMarkdown.indexOf(contextBefore);
    if (beforeIdx !== -1) {
      const anchorStart = beforeIdx + contextBefore.length;
      const afterIdx = cleanMarkdown.indexOf(contextAfter, anchorStart);
      if (afterIdx !== -1) {
        // The region between contextBefore and contextAfter is the new anchor area
        const gap = afterIdx - anchorStart;
        if (gap > 0 && gap < 500) return anchorStart;
      }
    }
  }

  // Fallback: try contextBefore only (only if it appears exactly once)
  if (contextBefore && contextBefore.length >= 10) {
    const firstIdx = cleanMarkdown.indexOf(contextBefore);
    if (firstIdx !== -1 && cleanMarkdown.indexOf(contextBefore, firstIdx + 1) === -1) {
      return firstIdx + contextBefore.length;
    }
  }

  // Fallback: try contextAfter only (only if it appears exactly once)
  // The anchor text should end right where contextAfter begins, so
  // subtract the anchor length to find where the anchor starts.
  if (contextAfter && contextAfter.length >= 10) {
    const firstIdx = cleanMarkdown.indexOf(contextAfter);
    if (
      firstIdx !== -1 &&
      firstIdx > 0 &&
      cleanMarkdown.indexOf(contextAfter, firstIdx + 1) === -1
    ) {
      return Math.max(0, firstIdx - comment.anchor.length);
    }
  }

  return null;
}

/** Longest recovered anchor to keep. Long enough to identify a heading or a
 * sentence opener, short enough that the card quote stays readable. */
const MAX_RECOVERED_ANCHOR = 120;
/** Below this, the recovered text is too generic to be worth re-anchoring to. */
const MIN_RECOVERED_ANCHOR = 8;
/** List bullets, heading hashes, blockquote arrows, ordered-list numbering and
 * leading table pipes: document scaffolding that is never part of an anchor. */
export const LEADING_SCAFFOLDING = /^(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+|\|\s*)+/;
/**
 * Lines recovery refuses, because nothing it could extract from them would be
 * findable in the rendered document. Recovery is the ONLY producer of anchors
 * read out of source text — every other anchor comes from DOM textContent —
 * and `anchorResolves` also compares against source, so it structurally cannot
 * catch a source-only string. Each entry here is a construct where source and
 * rendered text diverge:
 *
 * - fence delimiters and `|---|` rows: not text at all
 * - HTML comments: dropped by rehype
 * - table rows: adjacent cells concatenate with NO separator in the DOM
 *   (`MetricTargetOwner`), while any readable extraction would put something
 *   between them; `flexibleIndexOf` requires at least one whitespace character
 *   between parts, so a spaced candidate can never match
 * - footnote definitions: rendered into a separate Footnotes section, so the
 *   marker's position says nothing about where the text ends up
 */
const NON_PROSE_LINE =
  /^(?:```|~~~|<!--|\[\^[^\]]*\]:|\|?\s*:?-{3,}:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$)/;
/**
 * An HTML entity in the source. Recovery is the only producer of anchors read
 * out of source text — every other anchor comes from DOM textContent — so it
 * is the only place where `&amp;` can reach an anchor while the rendered
 * document holds `&`. `anchorResolves` compares against the source too and
 * cannot catch the divergence, so the candidate would be stored, suppress the
 * orphan badge, and match nothing in the viewer. Fail closed instead: the
 * comment orphans loudly, exactly as it did before recovery existed.
 */
const HTML_ENTITY = /&(?:#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/;

/**
 * Derive a replacement anchor from the text that now follows a marker.
 *
 * `newlineBudget` is how many newlines may separate the marker's offset from
 * its anchor before the two count as different blocks: 0 for a standalone
 * marker (whose own trailing newline was already stripped, leaving the next
 * line flush against the offset) and 1 for an inline marker that ends its
 * line. Crossing a blank line means the block the marker introduced is gone
 * rather than rewritten, and skipping over it would silently re-point the
 * comment at an unrelated later section while suppressing its orphan badge.
 *
 * Returns null when nothing usable follows — the marker sits at the end of
 * the file, or a blank line separates it from the next content, or that
 * content is pure structure — in which case the comment is genuinely orphaned
 * and should be flagged as such.
 */
export function recoverAnchorAtOffset(
  cleanMarkdown: string,
  cleanOffset: number,
  newlineBudget: number,
): string | null {
  let start = cleanOffset;
  let newlines = 0;
  while (start < cleanMarkdown.length && /\s/.test(cleanMarkdown[start])) {
    if (cleanMarkdown[start] === '\n' && ++newlines > newlineBudget) return null;
    start++;
  }
  if (start >= cleanMarkdown.length) return null;

  const lineEnd = cleanMarkdown.indexOf('\n', start);
  const line = cleanMarkdown.slice(start, lineEnd === -1 ? cleanMarkdown.length : lineEnd);
  const trimmed = line.trim();
  if (NON_PROSE_LINE.test(trimmed) || HTML_ENTITY.test(line)) return null;
  // A pipe separates table cells, except in inline code: there it is a union
  // type or a CLI flag the reader really does see.
  for (let at = line.indexOf('|'); at !== -1; at = line.indexOf('|', at + 1)) {
    if (!isInsideCodeBlock(start + at, getInlineCodeRanges(cleanMarkdown))) return null;
  }
  const afterScaffolding = line.replace(LEADING_SCAFFOLDING, '');
  const body = afterScaffolding.trim();
  if (!body) return null;

  // Emphasis (#198) and code spans (#201) pair across lines, so the line alone
  // cannot tell a `**` or a backtick that pairs further up or down from text:
  // take the pairing from the document.
  const bodyStart = start + line.length - afterScaffolding.length + afterScaffolding.search(/\S/);
  let candidate = stripRangeInDocument(cleanMarkdown, bodyStart, bodyStart + body.length).trim();
  if (candidate.length > MAX_RECOVERED_ANCHOR) {
    candidate = candidate.slice(0, MAX_RECOVERED_ANCHOR);
    // Back off to a word boundary so the quote does not end mid-word. The
    // result stays a prefix of the real text, so it still matches the document.
    const lastSpace = candidate.lastIndexOf(' ');
    if (lastSpace >= MIN_RECOVERED_ANCHOR) candidate = candidate.slice(0, lastSpace);
    candidate = candidate.trim();
  }
  return candidate.length >= MIN_RECOVERED_ANCHOR ? candidate : null;
}

/**
 * Escapes what a marker's JSON must never hold bare. `-->` and `--!>` would
 * close the HTML comment early (the HTML spec treats both as comment-close
 * sequences). A `|` would split the table row a marker sits in, since GitHub
 * and other GFM renderers split rows on pipes before they read HTML comments.
 * Every Unicode escape here is one JSON.parse reads back as the original
 * character, so the comment's content is unchanged. Every marker writer uses
 * this, so they all agree.
 */
export function escapeMarkerJson(json: string): string {
  return json.replace(/-->/g, '--\\u003e').replace(/--!>/g, '--!\\u003e').replace(/\|/g, '\\u007c');
}

export function serializeComment(comment: MdComment): string {
  // Strip the parse-time fields: they're derived from the current document
  // state on every parse, never persisted into the marker
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { cleanOffset, wordsAt, recoveredAnchor, anchorStale, anchorElsewhere, ...data } = comment;
  return `<!-- @comment${escapeMarkerJson(JSON.stringify(data))} -->`;
}

/**
 * Among multiple occurrences of an anchor in plain text, pick the one that
 * best matches the user's original selection using whitespace-normalized
 * context matching, with hintOffset proximity as tiebreaker.
 *
 * Context strings come from container.textContent (DOM space) while the
 * plain text comes from stripInlineFormatting (markdown space). These can
 * differ in whitespace around block boundaries (\n\n vs \n) and unhandled
 * constructs (links, images). Whitespace normalization makes the comparison
 * robust against this drift.
 */
export function pickBestOccurrence(
  plain: string,
  occurrences: number[],
  anchor: string,
  hintOffset: number,
  contextBefore?: string,
  contextAfter?: string,
): number {
  if (occurrences.length <= 1) return occurrences[0];

  // When no context is available, fall back to nearest hintOffset
  if (!contextBefore && !contextAfter) {
    return occurrences.reduce((b, idx) =>
      Math.abs(idx - hintOffset) < Math.abs(b - hintOffset) ? idx : b,
    );
  }

  // Normalize whitespace: collapse runs into single spaces to handle
  // blank-line drift (\n\n in markdown vs \n in rendered HTML)
  const normCtxBefore = contextBefore?.replace(/\s+/g, ' ') ?? '';
  const normCtxAfter = contextAfter?.replace(/\s+/g, ' ') ?? '';

  // Word-only context: keep only [A-Za-z0-9_]. Bridges the gap when DOM
  // textContent and markdown plaintext disagree on non-word separators —
  // most importantly tables, where DOM concatenates cell text with no
  // separator (e.g. "beginsbuild_completedMUST") but markdown plaintext
  // keeps `|` and spaces between cells.
  const wordCtxBefore = contextBefore?.replace(/\W+/g, '') ?? '';
  const wordCtxAfter = contextAfter?.replace(/\W+/g, '') ?? '';

  let bestOcc = occurrences[0];
  let bestScore = -1;
  let bestDist = Infinity;

  for (const occ of occurrences) {
    let score = 0;

    // Score by matching suffix of contextBefore (working backwards from anchor start)
    if (normCtxBefore) {
      const windowSize = normCtxBefore.length * 2; // extra room for pre-normalization whitespace
      const rawBefore = plain.slice(Math.max(0, occ - windowSize), occ);
      const normBefore = rawBefore.replace(/\s+/g, ' ');
      for (let j = 1; j <= Math.min(normBefore.length, normCtxBefore.length); j++) {
        if (normBefore[normBefore.length - j] === normCtxBefore[normCtxBefore.length - j]) {
          score++;
        } else {
          break;
        }
      }
    }

    // Score by matching prefix of contextAfter (working forwards from anchor end)
    if (normCtxAfter) {
      const afterStart = occ + anchor.length;
      const windowSize = normCtxAfter.length * 2;
      const rawAfter = plain.slice(afterStart, afterStart + windowSize);
      const normAfter = rawAfter.replace(/\s+/g, ' ');
      for (let j = 0; j < Math.min(normAfter.length, normCtxAfter.length); j++) {
        if (normAfter[j] === normCtxAfter[j]) {
          score++;
        } else {
          break;
        }
      }
    }

    // Additional score from word-only suffix/prefix match. Independent from
    // the whitespace-normalized score so prose disambiguation is unaffected.
    if (wordCtxBefore) {
      const windowSize = wordCtxBefore.length * 4; // generous: pipes/spaces inflate window
      const wordBefore = plain.slice(Math.max(0, occ - windowSize), occ).replace(/\W+/g, '');
      for (let j = 1; j <= Math.min(wordBefore.length, wordCtxBefore.length); j++) {
        if (wordBefore[wordBefore.length - j] === wordCtxBefore[wordCtxBefore.length - j]) {
          score++;
        } else {
          break;
        }
      }
    }

    if (wordCtxAfter) {
      const afterStart = occ + anchor.length;
      const windowSize = wordCtxAfter.length * 4;
      const wordAfter = plain.slice(afterStart, afterStart + windowSize).replace(/\W+/g, '');
      for (let j = 0; j < Math.min(wordAfter.length, wordCtxAfter.length); j++) {
        if (wordAfter[j] === wordCtxAfter[j]) {
          score++;
        } else {
          break;
        }
      }
    }

    const dist = Math.abs(occ - hintOffset);
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      bestScore = score;
      bestOcc = occ;
      bestDist = dist;
    }
  }

  return bestOcc;
}

/**
 * `text` with `ranges` (sorted, non-overlapping) removed. `toText` maps an
 * offset in the result back to `text`; an offset where a range was removed
 * maps past it. `spans` says whether [from, to) in the result had a range
 * removed from its inside.
 */
function withoutRanges(
  text: string,
  ranges: readonly CodeBlockRange[],
): { text: string; toText: (off: number) => number; spans: (from: number, to: number) => boolean } {
  let view = '';
  let from = 0;
  // Where each range was, in the result.
  const at: number[] = [];
  for (const { start, end } of ranges) {
    view += text.slice(from, start);
    at.push(view.length);
    from = end;
  }
  view += text.slice(from);
  const toText = (off: number): number => {
    let added = 0;
    ranges.forEach(({ start, end }, k) => {
      if (at[k] <= off) added += end - start;
    });
    return off + added;
  };
  const spans = (lo: number, hi: number) => at.some((p) => p > lo && p < hi);
  return { text: view, toText, spans };
}

/**
 * Every place `anchor` occurs in `text`: flexible whitespace matching, so
 * browser-collapsed newlines in sel.toString() match source newlines, and
 * failing that a segment search for cross-element selections (newlines/tabs).
 */
function findAnchorOccurrences(text: string, anchor: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  for (let from = 0; ; ) {
    const fm = flexibleIndexOf(text, anchor, from);
    if (!fm) break;
    found.push(fm);
    from = fm.start + 1;
  }
  if (found.length > 0) return found;
  const segments = anchor
    .split(/[\n\t]+/)
    .map((seg) => seg.trim())
    .filter(Boolean);
  return segments.length > 0 ? findAllSegments(text, segments) : [];
}

export interface InsertCommentExtras {
  agentInitiated?: boolean;
  /** When true, the marker represents an mdr_ask question; the UI surfaces it
   *  as a pending agent question (toast + palette entry). When false/omitted,
   *  the marker is a fire-and-forget mdr_comment comment with no toast. */
  expectsReply?: boolean;
  sessionId?: string;
  /** Present on mdr_critique decision markers. Stored verbatim. */
  decision?: DecisionSpec;
  /** Present on a sent decision that was compacted into an ordinary thread. */
  decided?: DecidedRecord;
  /**
   * For a selection made in the rendered view, the source ranges of the HTML
   * comments that view hides (findHiddenHtmlComments); see
   * resolveAnchorOffset. Used to find the anchor, never written to the marker.
   */
  hiddenRanges?: readonly CodeBlockRange[];
}

/**
 * Resolve where an anchor sits in comment-free markdown: the clean offset that
 * insertComment uses before it relocates out of protected containers. Pure, so
 * the UI can ask at selection time whether a selection can be placed at all.
 * Returns null when the anchor cannot be found.
 */
export function resolveAnchorOffset(
  cleanMarkdown: string,
  anchor: string,
  opts: {
    contextBefore?: string;
    contextAfter?: string;
    hintOffset?: number;
    /**
     * Source ranges, sorted, of the HTML comments the rendered view hides,
     * for a selection made there (findHiddenHtmlComments in the render
     * pipeline). Callers without a rendered selection omit it.
     */
    hiddenRanges?: readonly CodeBlockRange[];
  } = {},
): number | null {
  const { contextBefore, contextAfter, hintOffset, hiddenRanges = [] } = opts;
  let insertionCleanOffset: number | null = null;

  // When hintOffset is provided (from DOM selection), search in plain-text space
  // first. This is the same coordinate space as hintOffset and sees through
  // markdown formatting, so it correctly handles duplicates where one occurrence
  // is formatted (e.g. **foo**) and another is not (foo).
  if (hintOffset !== undefined) {
    const { plain, toCleanOffset, toPlainOffset } = stripInlineFormatting(cleanMarkdown);

    // A selection made in the rendered view has none of the text of the HTML
    // comments it hides, and neither does its context, while `plain` keeps
    // them. Next to the selected occurrence, a hidden comment broke the
    // context match at its first character and a later occurrence followed
    // by the same words won (#206). So the anchor is found and ranked in
    // `plain` without them.
    // Ranges out of order or overlapping cannot be removed cleanly; the
    // search then reads `plain` whole, as it did before.
    const usable = hiddenRanges.every(
      (r, k) => r.start < r.end && (k === 0 || hiddenRanges[k - 1].end <= r.start),
    );
    const asRendered =
      hiddenRanges.length > 0 && usable
        ? withoutRanges(
            plain,
            hiddenRanges.map((r) => ({ start: toPlainOffset(r.start), end: toPlainOffset(r.end) })),
          )
        : null;
    const text = asRendered ? asRendered.text : plain;

    const occs = findAnchorOccurrences(text, anchor);
    if (occs.length > 0) {
      const starts = occs.map((o) => o.start);
      const best =
        starts.length === 1
          ? starts[0]
          : pickBestOccurrence(text, starts, anchor, hintOffset, contextBefore, contextAfter);
      if (asRendered) {
        const { start, end } = occs[starts.indexOf(best)];
        // The reader selected text that runs across a hidden comment, which
        // has no unbroken source to anchor to. Every fallback below would put
        // the comment beside another occurrence, so it cannot take one.
        if (asRendered.spans(start, end)) return null;
        insertionCleanOffset = toCleanOffset(asRendered.toText(start));
      } else {
        insertionCleanOffset = toCleanOffset(best);
      }
    }
  }

  // Fallback when no hintOffset: use exact match in clean markdown (first occurrence)
  if (insertionCleanOffset === null) {
    const cleanIdx = cleanMarkdown.indexOf(anchor);
    if (cleanIdx !== -1) {
      insertionCleanOffset = cleanIdx;
    }
  }

  // Fallback: cross-element selections with newlines/tabs, via segment search
  if (insertionCleanOffset === null) {
    const segments = anchor
      .split(/[\n\t]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length > 0) {
      const segResult = findSegments(cleanMarkdown, segments);
      if (segResult !== null) {
        insertionCleanOffset = segResult.start;
      }

      // If that fails, try in formatting-stripped text and map back
      if (insertionCleanOffset === null) {
        // Every segment must resolve, in order, not just the first: a selection
        // whose later lines are missing from the document is not placeable.
        const { plain, toCleanOffset } = stripInlineFormatting(cleanMarkdown);
        const sr = findSegments(plain, segments);
        if (sr !== null) {
          insertionCleanOffset = toCleanOffset(sr.start);
        }
      }
    }
  }

  return insertionCleanOffset;
}

/** True when a selection can be placed in cleanMarkdown (see resolveAnchorOffset). */
export function canPlaceAnchor(
  cleanMarkdown: string,
  sel: { text: string; contextBefore?: string; contextAfter?: string; offset?: number },
  hiddenRanges?: readonly CodeBlockRange[],
): boolean {
  return (
    resolveAnchorOffset(cleanMarkdown, sel.text, {
      contextBefore: sel.contextBefore,
      contextAfter: sel.contextAfter,
      hintOffset: sel.offset,
      hiddenRanges,
    }) !== null
  );
}

/**
 * Where a marker for `at` goes when `at` is in a footnote's syntax: before a
 * call (`[^1]`), and after the label a note opens with (`[^1]: `). Null when it
 * is not.
 */
function footnoteSyntaxAt(md: string, at: number): number | null {
  const start = md.lastIndexOf('\n', at - 1) + 1;
  const eol = md.indexOf('\n', at);
  const line = md.slice(start, eol === -1 ? md.length : eol);
  // Past an escaped character: `\[^1]` is text.
  for (const m of line.matchAll(/\\.|\[\^[^\]\s[]+\](:[ \t]*)?/g)) {
    if (m[0][0] === '\\') continue;
    const from = start + m.index;
    const to = from + m[0].length;
    if (from > at) break;
    if (m[1] && opensLine(md, from)) {
      if (at < to) return to;
    } else if (at > from && at < to - (m[1]?.length ?? 0)) return from;
  }
  return null;
}

export function insertComment(
  rawMarkdown: string,
  anchor: string,
  commentText: string,
  author: string = 'User',
  contextBefore?: string,
  contextAfter?: string,
  hintOffset?: number,
  commentId: string = randomId(),
  extras?: InsertCommentExtras,
): string {
  const comment: MdComment = {
    id: commentId,
    anchor,
    text: commentText,
    author,
    timestamp: new Date().toISOString(),
    ...(contextBefore ? { contextBefore } : {}),
    ...(contextAfter ? { contextAfter } : {}),
    ...(extras?.agentInitiated ? { agentInitiated: true } : {}),
    ...(extras?.expectsReply ? { expectsReply: true } : {}),
    ...(extras?.sessionId ? { sessionId: extras.sessionId } : {}),
    ...(extras?.decision ? { decision: extras.decision } : {}),
    ...(extras?.decided ? { decided: extras.decided } : {}),
  };

  // Find the anchor text in the CLEAN markdown (no comment markers),
  // then map the position back to the raw markdown.
  const { cleanMarkdown, cleanToRawOffset } = parseComments(rawMarkdown);

  const insertionCleanOffset = resolveAnchorOffset(cleanMarkdown, anchor, {
    contextBefore,
    contextAfter,
    hintOffset,
    hiddenRanges: extras?.hiddenRanges,
  });

  if (insertionCleanOffset === null) return rawMarkdown;

  // The anchor is unaffected by where the marker goes: it stays the real text,
  // so highlighting, orphan detection, and agent handoff all keep working.
  const place = markerPlacement(cleanMarkdown)(insertionCleanOffset);

  // Insert marker BEFORE the anchor text in the raw markdown.
  // When relocated out of a container, place the marker on its own line so the
  // opening fence stays at column 0 (otherwise other renderers won't parse it).
  const rawInsertionPoint = cleanToRawOffset(place.offset);

  const marker = serializeComment(comment);
  // The document's own line ending, so a CRLF file stays CRLF.
  const newline = cleanMarkdown.includes('\r\n') ? '\r\n' : '\n';
  const before = place.leadingNewline ? newline : '';
  const after = place.ownLine ? newline : '';
  return (
    rawMarkdown.slice(0, rawInsertionPoint) +
    before +
    marker +
    after +
    rawMarkdown.slice(rawInsertionPoint)
  );
}

/** The start of a line up to its text: the marks of any quotes, list items and
 *  footnotes it opens. A marker right after them makes an HTML block of the line. */
const OPENS_LINE = /^\uFEFF?(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])|\[\^[^\]\s]+\]:))*[ \t]*$/;

/** Where a marker is written, and whether it takes a line of its own there. */
interface MarkerPlace {
  offset: number;
  ownLine: boolean;
  /** The line it goes below has no break yet, so it brings one. */
  leadingNewline?: boolean;
}

/**
 * Where a marker meant for an offset of `cleanMarkdown` is written.
 *
 * Some containers cannot hold an inline marker: it is literal text inside a
 * fenced code block, illegal nesting inside an HTML comment (the first
 * `-->` closes the outer comment and the rest becomes visible text), and
 * invalid syntax inside frontmatter (a comment body containing `: ` breaks
 * the YAML parse outright). An offset in one goes to the nearest legal
 * position outside the container.
 *
 * Code spans (#123) and code blocks the regex misses (#136) come from the
 * renderer's parse, but only to decide where NOT to write: detection keeps
 * its regexes, and #30's rewrite, which let the parse decide where detection
 * looks, corrupted documents six ways. Each pass below can only move the
 * offset to a position outside every container the passes before it
 * protect, and codePlacement repeats until that holds for all code blocks.
 */
export function markerPlacement(cleanMarkdown: string): (offset: number) => MarkerPlace {
  const fencedRanges = getCodeBlockRanges(cleanMarkdown);
  const { blocks: codeBlocks } = getParsedCode(cleanMarkdown);
  const frontmatter = getFrontmatterRange(cleanMarkdown);
  const outsideCode = codePlacement(cleanMarkdown);
  const nonHtmlRegions = [...fencedRanges, ...codeBlocks, ...(frontmatter ? [frontmatter] : [])];
  // Code spans are scanned first and excluded from the comment pass: a
  // `<!--` inside backticks is text, not an unclosed comment running to EOF
  // that would drag every later marker up to it.
  const codeSpans = getInlineCodeRanges(cleanMarkdown);
  const htmlComments = getHtmlCommentRanges(cleanMarkdown, [...nonHtmlRegions, ...codeSpans]);
  const protectedRanges = [...nonHtmlRegions, ...htmlComments];
  const { wholeLinks: links } = getParsedText(cleanMarkdown);
  const lineStartAt = (at: number) => (at === 0 ? 0 : cleanMarkdown.lastIndexOf('\n', at - 1) + 1);
  return (from) => {
    let { offset, ownLine } = outsideCode(from);
    let leadingNewline = false;
    // Frontmatter: after the closing fence. It cannot go before, since
    // frontmatter is only recognized at offset 0, so this is the one
    // container the marker trails rather than leads.
    if (frontmatter && offset >= frontmatter.start && offset < frontmatter.end) {
      offset = frontmatter.end;
      ownLine = true;
      // A frontmatter-only document has no newline after the closing fence,
      // so break the line first or the marker lands on the `---` itself.
      leadingNewline = cleanMarkdown[frontmatter.end - 1] !== '\n';
    }
    // HTML comments: before the block. Only claim a whole line when the
    // comment owns one; an inline note keeps its paragraph intact.
    // Order matters and is safe in exactly one direction: this pass can only
    // move the offset to a `<!--` that lies outside every fence and outside
    // the frontmatter, so it can never undo the two passes above. Reordering
    // these three, or dropping the exclusions, breaks that.
    for (const range of htmlComments) {
      if (offset >= range.start && offset < range.end) {
        offset = range.start;
        ownLine = range.start === 0 || cleanMarkdown[range.start - 1] === '\n';
      }
    }
    // Inline code: before the opening backticks (#123). Inside, the marker is
    // literal code to every other renderer. Last, because the parser never
    // starts a code span inside a fence, frontmatter or an HTML comment. The
    // check below holds that even where our scanners and the parser disagree
    // (an unclosed inline `<!--`, which only our scanner runs to EOF): a move
    // that would land in a protected range is not made.
    for (const range of codeSpans) {
      if (
        offset > range.start &&
        offset < range.end &&
        !isInsideCodeBlock(range.start, protectedRanges)
      ) {
        offset = range.start;
        ownLine = false;
      }
    }
    // A footnote's syntax: a marker in a call (`[^1]`), or before or in the
    // label a note opens with, leaves both to be drawn as written. One on a
    // line of its own above the label does not.
    const note = ownLine ? null : footnoteSyntaxAt(cleanMarkdown, offset);
    if (note !== null && !isInsideCodeBlock(offset, protectedRanges)) offset = note;
    // An address, or a link named by its label: in front of all of it (#562).
    // Not where it opens its line: a marker there makes an HTML block of the
    // line, and an address in angle brackets is then a tag, which GitHub drops.
    const link = ownLine ? undefined : links.find((r) => offset > r.start && offset < r.end);
    if (
      link &&
      !OPENS_LINE.test(cleanMarkdown.slice(lineStartAt(link.start), link.start)) &&
      !isInsideCodeBlock(link.start, protectedRanges)
    ) {
      offset = link.start;
    }
    return { offset, ownLine, leadingNewline };
  };
}

/**
 * Where a marker meant for an offset of `cleanMarkdown` goes so that no code block
 * holds it: that offset itself, or on a line of its own above the block it is in.
 */
export function codePlacement(cleanMarkdown: string): (offset: number) => MarkerPlace {
  // Fences as detection finds them (the regex), plus every code block the
  // parser finds (#136): nested in a blockquote or list item, indented, or
  // after a line that only looks like a fence. The parser also knows where
  // an unclosed fence really ends (at the end of its list item, say), so
  // the regex is not told to run one to EOF here.
  const fencedRanges = getCodeBlockRanges(cleanMarkdown);
  const { blocks: codeBlocks, topLevel } = getParsedCode(cleanMarkdown);
  // Moved until nothing moves. A regex move lands at a raw line start with
  // no idea of containers, and a marker on its own line inside a list,
  // blockquote or paragraph splits it; the last rule snaps any own-line
  // marker to the start of the top-level block around it. Each move can
  // land inside another range (a mis-paired regex fence covering a list's
  // start, say), and a marker must end up outside all of them or detection,
  // which reads the regex's ranges, would not find it. Offsets only ever
  // decrease, so this ends.
  return (offset) => {
    let ownLine = false;
    for (let moved = true; moved; ) {
      moved = false;
      for (const range of fencedRanges) {
        if (offset >= range.start && offset <= range.end) {
          if (offset !== range.start) moved = true;
          offset = range.start;
          ownLine = true;
        }
      }
      for (const block of codeBlocks) {
        if (offset >= block.start && offset < block.end) {
          if (offset !== block.target) moved = true;
          offset = block.target;
          ownLine = true;
        }
      }
      if (ownLine) {
        for (const block of topLevel) {
          if (offset > block.start && offset < block.end) {
            offset = block.start;
            moved = true;
          }
        }
      }
    }
    return { offset, ownLine };
  };
}

/** Whether an offset of `cleanMarkdown` is in a fenced block, as the page draws them. */
export function fencedCodeIn(cleanMarkdown: string): (offset: number) => boolean {
  const fenced = getParsedCode(cleanMarkdown).blocks.filter((b) =>
    /^(?:`{3}|~{3})/.test(cleanMarkdown.slice(b.start, b.start + 3)),
  );
  return (offset) => fenced.some((b) => offset > b.start && offset <= b.end);
}

export function removeComment(rawMarkdown: string, commentId: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id === commentId) return { type: 'remove' };
    return { type: 'keep' };
  });
}

export function resolveComment(rawMarkdown: string, commentId: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id === commentId) {
      return {
        type: 'replace',
        comment: {
          ...comment,
          resolved: true,
          status: 'resolved',
        },
      };
    }
    return { type: 'keep' };
  });
}

export function unresolveComment(rawMarkdown: string, commentId: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id === commentId) {
      return {
        type: 'replace',
        comment: {
          ...comment,
          resolved: false,
          status: 'open',
        },
      };
    }
    return { type: 'keep' };
  });
}

export function editComment(rawMarkdown: string, commentId: string, newText: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id === commentId) {
      return {
        type: 'replace',
        comment: {
          ...comment,
          text: newText,
        },
      };
    }
    return { type: 'keep' };
  });
}

function updateReplies(
  rawMarkdown: string,
  commentId: string,
  updater: (replies: CommentReply[]) => CommentReply[] | null,
): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id !== commentId) return { type: 'keep' };

    const nextReplies = updater(comment.replies ?? []);
    if (nextReplies === null) return { type: 'keep' };

    if (nextReplies.length === 0) {
      const nextComment = { ...comment };
      delete nextComment.replies;
      return {
        type: 'replace',
        comment: nextComment,
      };
    }

    return {
      type: 'replace',
      comment: { ...comment, replies: nextReplies },
    };
  });
}

export function updateCommentAnchor(
  rawMarkdown: string,
  commentId: string,
  newAnchor: string,
  /** Where the new anchor is in the clean markdown, for a caller that knows. */
  anchorAt?: number,
): string {
  // Recompute contextBefore/contextAfter from the clean markdown so they stay
  // consistent with the new anchor. Without this, later fuzzy re-matching can
  // attach the comment to the wrong text after document edits.
  // Use the comment's cleanOffset to find the right occurrence when the anchor
  // text appears multiple times.
  const { cleanMarkdown, comments } = parseComments(rawMarkdown);
  const target = comments.find((c) => c.id === commentId);
  let newContextBefore: string | undefined;
  let newContextAfter: string | undefined;
  if (target?.cleanOffset !== undefined) {
    // Where the comment's words are now, which is not always at its marker: one
    // for code or for a link stands in front of all of it (#123, #136, #562).
    // A highlight dragged by one edge keeps the other where it was.
    const words = target.wordsAt ?? target.cleanOffset;
    const anchorIdx =
      anchorAt ??
      [words, words + target.anchor.length - newAnchor.length].find(
        (at) => at >= 0 && cleanMarkdown.startsWith(newAnchor, at),
      ) ??
      words;
    const CONTEXT_LEN = 30;
    const beforeStart = Math.max(0, anchorIdx - CONTEXT_LEN);
    newContextBefore = cleanMarkdown.slice(beforeStart, anchorIdx);
    const afterEnd = Math.min(cleanMarkdown.length, anchorIdx + newAnchor.length + CONTEXT_LEN);
    newContextAfter = cleanMarkdown.slice(anchorIdx + newAnchor.length, afterEnd);
  }

  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id === commentId) {
      return {
        type: 'replace',
        comment: {
          ...comment,
          anchor: newAnchor,
          ...(newContextBefore !== undefined ? { contextBefore: newContextBefore } : {}),
          ...(newContextAfter !== undefined ? { contextAfter: newContextAfter } : {}),
        },
      };
    }
    return { type: 'keep' };
  });
}

/**
 * Move a comment marker to a new anchor location in the raw markdown.
 *
 * Preserves id, author, timestamp, text, replies, and status (including the
 * legacy `resolved` boolean). Recomputes contextBefore / contextAfter from
 * the new surroundings.
 *
 * Returns the raw markdown unchanged when:
 *   - the comment id is not found
 *   - `hintOffset` is undefined and `newAnchor` is not present in the clean
 *     markdown (callers should validate first)
 *   - `insertComment` cannot place the marker
 *
 * @param hintOffset optional plain-text offset to disambiguate duplicate
 *   occurrences of the anchor. When provided, the anchor-presence guard is
 *   skipped and `insertComment` resolves placement using the offset.
 */
export function moveComment(
  rawMarkdown: string,
  commentId: string,
  newAnchor: string,
  hintOffset?: number,
): string {
  const { cleanMarkdown, comments } = parseComments(rawMarkdown);
  const existing = comments.find((c) => c.id === commentId);
  if (!existing) return rawMarkdown;

  if (hintOffset === undefined && !cleanMarkdown.includes(newAnchor)) {
    return rawMarkdown;
  }

  const withoutOld = removeComment(rawMarkdown, commentId);
  // The marker may go in front of what holds the words, which can have them twice.
  const anchorAt = resolveAnchorOffset(cleanMarkdown, newAnchor, { hintOffset }) ?? undefined;

  const reinserted = insertComment(
    withoutOld,
    newAnchor,
    existing.text,
    existing.author,
    undefined,
    undefined,
    hintOffset,
    commentId,
    {
      agentInitiated: existing.agentInitiated,
      expectsReply: existing.expectsReply,
      sessionId: existing.sessionId,
      decision: existing.decision,
      decided: existing.decided,
    },
  );

  if (reinserted === withoutOld) return rawMarkdown;

  const patched = transformCommentMarkers(reinserted, (c) => {
    if (c?.id !== commentId) return { type: 'keep' };
    return {
      type: 'replace',
      comment: {
        ...c,
        timestamp: existing.timestamp,
        ...(existing.replies ? { replies: existing.replies } : {}),
        ...(existing.status !== undefined ? { status: existing.status } : {}),
        ...(existing.resolved !== undefined ? { resolved: existing.resolved } : {}),
      },
    };
  });

  return updateCommentAnchor(patched, commentId, newAnchor, anchorAt);
}

export function addReply(
  rawMarkdown: string,
  commentId: string,
  text: string,
  author: string = 'User',
): string {
  const reply: CommentReply = {
    id: randomId(),
    text,
    author,
    timestamp: new Date().toISOString(),
    // Written from mdr's own UI, so a person's, whatever name it carries: a
    // colleague, or the reader after renaming themselves (#102).
    agent: false,
  };

  // Use transformCommentMarkers directly so we can clear `expectsReply` on the
  // same write — an agentInitiated question that's been answered inline is no
  // longer pending. selectAgentAsks already filters out markers with non-empty
  // replies, but persisting a flag that no longer applies is misleading and
  // can mask future bugs in code that consults the field directly.
  let found = false;
  const result = transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id !== commentId) return { type: 'keep' };
    found = true;
    const existingReplies = comment.replies ?? [];
    const next = { ...comment, replies: [...existingReplies, reply] };
    // A decision stays pending until its deck is sent, whoever replies.
    if (next.expectsReply && !next.decision) delete next.expectsReply;
    return { type: 'replace', comment: next };
  });
  return found ? result : rawMarkdown;
}

/**
 * Append a reply to an existing top-level comment by id.
 * Returns `content` unchanged when the commentId is not found.
 *
 * Any reply (from user or agent) marks the question as answered, so this
 * also clears `expectsReply` on the target marker — same semantic as
 * `addReply`. Without this, an agent-self-reply via mdr_comment would leave
 * the marker carrying expectsReply:true forever.
 */
export function appendReply(
  content: string,
  commentId: string,
  reply: { id: string; text: string; author: string; timestamp: string; agent?: boolean },
): string {
  // Track whether the target comment was found so we can detect "not found".
  let found = false;
  const result = transformCommentMarkers(content, (comment) => {
    if (comment?.id !== commentId) return { type: 'keep' };
    found = true;
    const existingReplies = comment.replies ?? [];
    const next = { ...comment, replies: [...existingReplies, reply] };
    // A decision stays pending until its deck is sent, whoever replies.
    if (next.expectsReply && !next.decision) delete next.expectsReply;
    return { type: 'replace', comment: next };
  });
  return found ? result : content;
}

function sameVerdict(a: Verdict | undefined, b: Verdict): boolean {
  if (!a) return false;
  if ('option' in a || 'option' in b) {
    return 'option' in a && 'option' in b && a.option === b.option && a.label === b.label;
  }
  if ('discuss' in a || 'discuss' in b) return 'discuss' in a && 'discuss' in b;
  return 'own' in a && 'own' in b;
}

/**
 * Record the user's verdict on a decision marker. The verdict lives on one
 * reply (the one carrying `verdict`); choosing again replaces that reply so a
 * marker never holds two verdicts. A hand-edited marker can arrive with more
 * than one, so the LAST one is the slot that gets replaced: that is the one
 * `decisionVerdict` reads, and writing to any other would leave the file
 * saying one thing and the deck showing another. Unlike addReply/appendReply
 * this does NOT clear `expectsReply`: a deck stays pending until the user
 * sends it. A changed answer with replies after it moves below them; an
 * unchanged one is a no-op. Returns the input unchanged when the comment is
 * not found.
 */
export function setVerdict(
  rawMarkdown: string,
  commentId: string,
  verdict: Verdict,
  note: string,
  author: string = 'User',
): string {
  let found = false;
  const result = transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id !== commentId) return { type: 'keep' };
    found = true;
    const existing = comment.replies ?? [];
    let slot = -1;
    for (let i = existing.length - 1; i >= 0; i--) {
      if (existing[i].verdict !== undefined) {
        slot = i;
        break;
      }
    }
    // Callers re-commit the note on blur, so an unchanged answer must not
    // move or re-timestamp anything.
    if (slot >= 0 && existing[slot].text === note && sameVerdict(existing[slot].verdict, verdict)) {
      return { type: 'keep' };
    }
    const reply: CommentReply = {
      id: slot >= 0 ? existing[slot].id : randomId(),
      text: note,
      author,
      timestamp: new Date().toISOString(),
      // The reader's own answer, written from mdr's UI, same as addReply.
      agent: false,
      verdict,
    };
    // A changed answer with replies after it moves to the end, so a Discuss
    // question reads as unanswered again until the agent replies.
    const replies =
      slot < 0
        ? [...existing, reply]
        : slot < existing.length - 1
          ? [...existing.filter((_, i) => i !== slot), reply]
          : existing.map((r, i) => (i === slot ? reply : r));
    return { type: 'replace', comment: { ...comment, replies } };
  });
  return found ? result : rawMarkdown;
}

/**
 * Take back the user's answer to a decision: drop every reply that carries a
 * `verdict`, not only the last. A hand-edited marker can hold more than one,
 * and removing only the last would surface the one before it as the answer.
 * Other replies, `expectsReply` and the decision itself are kept, so the card
 * stays pending and unanswered. Returns the input unchanged when the comment
 * is not found or has no verdict.
 */
export function clearVerdict(rawMarkdown: string, commentId: string): string {
  let changed = false;
  const result = transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment?.id !== commentId) return { type: 'keep' };
    const existing = comment.replies ?? [];
    const replies = existing.filter((r) => r.verdict === undefined);
    if (replies.length === existing.length) return { type: 'keep' };
    changed = true;
    const next: MdComment = { ...comment, replies };
    if (replies.length === 0) delete next.replies;
    return { type: 'replace', comment: next };
  });
  return changed ? result : rawMarkdown;
}

export function editReply(
  rawMarkdown: string,
  commentId: string,
  replyId: string,
  newText: string,
): string {
  return updateReplies(rawMarkdown, commentId, (replies) => {
    const replyIndex = replies.findIndex((reply) => reply.id === replyId);
    if (replyIndex === -1) return null;

    return replies.map((reply) =>
      reply.id === replyId
        ? {
            ...reply,
            text: newText,
          }
        : reply,
    );
  });
}

export function removeReply(rawMarkdown: string, commentId: string, replyId: string): string {
  return updateReplies(rawMarkdown, commentId, (replies) => {
    const nextReplies = replies.filter((reply) => reply.id !== replyId);
    return nextReplies.length === replies.length ? null : nextReplies;
  });
}

/**
 * Diff two parsed comment lists and return the IDs of replies that exist in
 * `newComments` but not in `oldComments`. Handles replies on existing comments
 * AND replies on brand-new comments. Used to identify which reply timestamps
 * an external editor (typically an LLM agent) just added so we can override
 * them.
 */
export function findNewReplyIds(oldComments: MdComment[], newComments: MdComment[]): Set<string> {
  const newReplyIds = new Set<string>();
  const oldById = new Map(oldComments.map((c) => [c.id, c]));
  for (const newC of newComments) {
    const oldC = oldById.get(newC.id);
    const oldReplyIds = new Set((oldC?.replies ?? []).map((r) => r.id));
    for (const reply of newC.replies ?? []) {
      if (!oldReplyIds.has(reply.id)) {
        newReplyIds.add(reply.id);
      }
    }
  }
  return newReplyIds;
}

/**
 * Rewrite the `timestamp` field on every reply whose ID appears in `forceIds`,
 * setting it to `fallbackIso`. Used to override agent-supplied timestamps with
 * the file's mtime, since LLM agents can't reliably know "now" and tend to
 * hallucinate plausible-but-wrong values. Returns the original string if no
 * matching replies were found, so callers can detect a no-op.
 */
export function backfillReplyTimestamps(
  rawMarkdown: string,
  forceIds: ReadonlySet<string>,
  fallbackIso: string,
): string {
  if (forceIds.size === 0) return rawMarkdown;
  let mutated = false;
  const next = transformCommentMarkers(rawMarkdown, (comment) => {
    if (!comment?.replies?.length) return { type: 'keep' };

    let changed = false;
    const nextReplies = comment.replies.map((reply) => {
      if (forceIds.has(reply.id)) {
        changed = true;
        // A reply that arrived by an edit to the file came from outside mdr:
        // an agent following the review prompt, which is also why it has no
        // trustworthy timestamp (#102). One mdr wrote says so already.
        return { ...reply, timestamp: fallbackIso, agent: reply.agent ?? true };
      }
      return reply;
    });

    if (!changed) return { type: 'keep' };
    mutated = true;
    return { type: 'replace', comment: { ...comment, replies: nextReplies } };
  });
  return mutated ? next : rawMarkdown;
}

export function removeAllComments(rawMarkdown: string): string {
  return transformCommentMarkers(rawMarkdown, () => ({ type: 'remove' }));
}

export function resolveAllComments(rawMarkdown: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (!comment || getEffectiveStatus(comment) === 'resolved') {
      return { type: 'keep' };
    }
    return {
      type: 'replace',
      comment: {
        ...comment,
        resolved: true,
        status: 'resolved',
      },
    };
  });
}

export function removeResolvedComments(rawMarkdown: string): string {
  return transformCommentMarkers(rawMarkdown, (comment) => {
    if (comment && getEffectiveStatus(comment) === 'resolved') {
      return { type: 'remove' };
    }
    return { type: 'keep' };
  });
}

/** Search for ordered segments in text starting from a given offset, return the start and end offsets or null. */
/**
 * Whitespace-flexible indexOf: find `needle` in `haystack` starting from `startFrom`,
 * allowing any single whitespace char in the needle to match any single whitespace char
 * in the haystack (e.g. space matches newline). Returns {start, end} in haystack coords
 * or null if not found.
 *
 * Bail out after MAX_FLEXIBLE_SEARCH_ITERATIONS to prevent O(N*M) DoS when a
 * malicious file has a highly repetitive pattern and the anchor's first word
 * matches everywhere.
 */
const MAX_FLEXIBLE_SEARCH_ITERATIONS = 10_000;
function flexibleIndexOf(
  haystack: string,
  needle: string,
  startFrom = 0,
): { start: number; end: number } | null {
  // Fast path: exact match
  const exact = haystack.indexOf(needle, startFrom);
  if (exact !== -1) return { start: exact, end: exact + needle.length };

  // Split needle on whitespace runs, then search for the parts in order
  // with flexible whitespace between them
  const parts = needle.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    const idx = haystack.indexOf(parts[0], startFrom);
    return idx === -1 ? null : { start: idx, end: idx + parts[0].length };
  }

  let search = startFrom;
  let iterations = 0;
  while (search < haystack.length) {
    if (++iterations > MAX_FLEXIBLE_SEARCH_ITERATIONS) return null;
    const firstIdx = haystack.indexOf(parts[0], search);
    if (firstIdx === -1) return null;

    let pos = firstIdx + parts[0].length;
    let matched = true;
    for (let i = 1; i < parts.length; i++) {
      // Must have at least one whitespace char between parts
      if (pos >= haystack.length || !/\s/.test(haystack[pos])) {
        matched = false;
        break;
      }
      while (pos < haystack.length && /\s/.test(haystack[pos])) pos++;
      if (haystack.startsWith(parts[i], pos)) {
        pos += parts[i].length;
      } else {
        matched = false;
        break;
      }
    }
    if (matched) return { start: firstIdx, end: pos };
    search = firstIdx + 1;
  }
  return null;
}

function findSegments(
  text: string,
  segments: string[],
  startFrom = 0,
): { start: number; end: number } | null {
  let searchFrom = startFrom;
  let firstStart = -1;
  let lastEnd = -1;
  for (let i = 0; i < segments.length; i++) {
    const match = flexibleIndexOf(text, segments[i], searchFrom);
    if (!match) return null;
    if (i === 0) firstStart = match.start;
    lastEnd = match.end;
    searchFrom = lastEnd;
  }
  return firstStart === -1 ? null : { start: firstStart, end: lastEnd };
}

/** What may sit between two lines of an anchor that runs across lines: line
 *  breaks and spaces, a list item's bullet or number, a task box, a quote's
 *  `>`, a table's `|`. Anything else means the lines are not adjacent. */
const ANCHOR_LINE_GAP = /^(?:\s|[>|]|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[[ xX]\](?=\s))*$/;

/**
 * The spans in `cleanMarkdown` that an anchor running across lines covers:
 * each line of the anchor found in order, with only the syntax the source
 * has between them (a list item's `2. `, a quote's `> `), so a later copy of
 * one line never stretches a span across the document. Empty when the
 * anchor is one line or is not there.
 */
export function findAnchorSpans(
  cleanMarkdown: string,
  anchor: string,
): { start: number; end: number }[] {
  const segments = anchor
    .split(/[\n\t]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return [];
  const out: { start: number; end: number }[] = [];
  for (let from = 0; ; ) {
    const first = flexibleIndexOf(cleanMarkdown, segments[0], from);
    if (!first) break;
    let end: number | null = first.end;
    for (let i = 1; i < segments.length && end !== null; i++) {
      const next = flexibleIndexOf(cleanMarkdown, segments[i], end);
      end = next && ANCHOR_LINE_GAP.test(cleanMarkdown.slice(end, next.start)) ? next.end : null;
    }
    if (end !== null) out.push({ start: first.start, end });
    from = first.start + 1;
  }
  return out;
}

/** How far past a range its blocks are read, in text with no blank lines. */
const BLOCK_REACH = 4000;

/** The blocks of `text` that [from, to) reaches into, blank line to blank
 *  line, or the lines near it where those are too long to read on every key. */
function blocksAround(text: string, from: number, to: number): CodeBlockRange {
  const above = text.slice(Math.max(0, from - BLOCK_REACH), from);
  const below = text.slice(to, to + BLOCK_REACH);
  const before = above.lastIndexOf('\n\n');
  const after = below.indexOf('\n\n');
  const start = before >= 0 ? before + 2 : above.length < from ? above.indexOf('\n') + 1 : 0;
  const end =
    after >= 0
      ? after
      : to + below.length < text.length
        ? Math.max(0, below.lastIndexOf('\n'))
        : below.length;
  return { start: from - above.length + start, end: to + end };
}

// The editor asks for the same blocks again on every key, one for each comment
// on text the source writes another way.
const blockTextMemo = new Map<string, StrippedText>();
const BLOCK_TEXT_MEMO_SIZE = 1000;

function strippedBlock(md: string): StrippedText {
  let stripped = blockTextMemo.get(md);
  if (!stripped) {
    stripped = computeStrippedText(md);
    if (blockTextMemo.size >= BLOCK_TEXT_MEMO_SIZE)
      blockTextMemo.delete(blockTextMemo.keys().next().value as string);
    blockTextMemo.set(md, stripped);
  }
  return stripped;
}

export interface RenderedAnchor {
  start: number;
  end: number;
  /** It opens where the marker stands, nothing the page shows between them. */
  atMarker: boolean;
  /** No other place near the marker reads the same. */
  only: boolean;
}

/**
 * The source that an anchor taken from the rendered page covers, where the page
 * shows it another way: over bold text, a link, code or a character reference,
 * or over a line the source wraps. The one nearest `hint` in the blocks there,
 * which are read alone (reading the whole document takes a parse of it).
 */
export function findRenderedAnchor(
  cleanMarkdown: string,
  anchor: string,
  hint: number,
): RenderedAnchor | null {
  if (!/\S/.test(anchor)) return null;
  const { start: base, end } = blocksAround(
    cleanMarkdown,
    hint,
    Math.min(cleanMarkdown.length, hint + 2 * anchor.length + 200),
  );
  const source = cleanMarkdown.slice(base, end);
  const { plain, toCleanOffset, toPlainOffset } = strippedBlock(source);
  const found: { start: number; end: number }[] = [];
  // Any run of spaces or line break between the words is the same to the page:
  // a copy written with the anchor's own spaces is no better than one that wraps.
  const words = anchor
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const copies = new RegExp(words.join('\\s+'), 'g');
  for (let match = copies.exec(plain); match; match = copies.exec(plain)) {
    found.push({ start: match.index, end: match.index + match[0].length });
    copies.lastIndex = match.index + 1;
  }
  if (!found.length) found.push(...findAnchorSpans(plain, anchor));
  // The page shows a comment's text as it is written, or not at all.
  const notes = source.includes('<!--')
    ? getHtmlCommentRanges(source, [...getCodeBlockRanges(source), ...getInlineCodeRanges(source)])
    : [];
  const marker = toPlainOffset(hint - base);
  let best: RenderedAnchor | null = null;
  for (const match of found) {
    const start = toCleanOffset(match.start);
    if (notes.some((n) => start >= n.start && start < n.end)) continue;
    if (best && Math.abs(base + start - hint) >= Math.abs(best.start - hint)) continue;
    const last = toCleanOffset(match.end - 1);
    // A reference the page reads as one character ends where the next begins;
    // in code each of its letters is one. A diagram's `#amp;` is one too.
    const reference = (decodeDiagramReferenceAt(source, last)?.end ?? last + 1) - last;
    const read = match.end >= plain.length || toCleanOffset(match.end) >= last + reference;
    best = {
      start: base + start,
      end: base + last + (read ? reference : 1),
      atMarker: match.start >= marker && !plain.slice(marker, match.start).trim(),
      only: found.length === 1,
    };
  }
  return best;
}

/** What the rendered page reads for [from, to) of the source. */
export function renderedText(cleanMarkdown: string, from: number, to: number): string {
  const { start, end } = blocksAround(cleanMarkdown, from, to);
  const { plain, toPlainOffset } = strippedBlock(cleanMarkdown.slice(start, end));
  return plain
    .slice(toPlainOffset(from - start), toPlainOffset(to - start))
    .replace(/[ \t]*\n[ \t]*/g, ' ');
}

/** Find ALL occurrences of ordered segments in text. */
function findAllSegments(text: string, segments: string[]): { start: number; end: number }[] {
  const results: { start: number; end: number }[] = [];
  let startFrom = 0;
  while (true) {
    const result = findSegments(text, segments, startFrom);
    if (result === null) break;
    results.push(result);
    startFrom = result.start + 1;
  }
  return results;
}

// A character reference as micromark reads one: a case-sensitive named
// reference, 1 to 7 decimal digits, or 1 to 6 hex digits, always with the `;`.
const CHARACTER_REFERENCE_RE =
  /^&(?:#[xX]([0-9a-fA-F]{1,6});|#([0-9]{1,7});|([A-Za-z][A-Za-z0-9]{0,31});)/;

/**
 * Decode the character reference starting at `at` (which holds `&`), using the
 * renderer's own decoders so validation cannot drift from it. Returns null when
 * the text there is not a reference the renderer would decode.
 */
function decodeCharacterReferenceAt(md: string, at: number): { text: string; end: number } | null {
  const m = CHARACTER_REFERENCE_RE.exec(md.slice(at, at + 40));
  if (!m) return null;
  let text: string | false;
  if (m[1] !== undefined) text = decodeNumericCharacterReference(m[1], 16);
  else if (m[2] !== undefined) text = decodeNumericCharacterReference(m[2], 10);
  else text = decodeNamedCharacterReference(m[3]);
  if (text === false) return null;
  return { text, end: at + m[0].length };
}

/**
 * Decode the character a Mermaid label spells at `at`: `#amp;` and `#35;`, its
 * own way of writing one, or `&amp;`. Null when none starts there, or for a
 * name no character has (`#foo;`), which Mermaid leaves.
 */
function decodeDiagramReferenceAt(
  source: string,
  at: number,
): { text: string; end: number } | null {
  if (source[at] === '&') return decodeCharacterReferenceAt(source, at);
  if (source[at] !== '#') return null;
  const m = /^#(?:(\d{1,7})|([A-Za-z][A-Za-z0-9]{0,31}));/.exec(source.slice(at, at + 40));
  if (!m) return null;
  const text = m[1]
    ? decodeNumericCharacterReference(m[1], 10)
    : decodeNamedCharacterReference(m[2]);
  return text === false ? null : { text, end: at + m[0].length };
}

/** `labels`, from a diagram's source, with the characters as it draws them. */
export function decodeDiagramText(labels: string): string {
  return labels.replace(
    /#\w+;|&#?\w+;/g,
    (spelled) => decodeDiagramReferenceAt(spelled, 0)?.text ?? spelled,
  );
}

/**
 * End of the GFM bare autolink (`http://`, `https://`, `www.`) starting at
 * `at`, or -1 when none starts there. The renderer keeps a link's source
 * spelling, so references inside it are not decoded. Deliberately simple: the
 * run ends at whitespace or `<`, minus the trailing punctuation, unbalanced
 * `)` and entity-like `&name;` that GFM leaves out of the link.
 */
function bareAutolinkEnd(md: string, at: number): number {
  const prev = at > 0 ? md[at - 1] : ' ';
  const head = md.slice(at, at + 8).toLowerCase();
  const www = head.startsWith('www.');
  let bodyStart: number;
  if (head.startsWith('https://')) bodyStart = at + 8;
  else if (head.startsWith('http://')) bodyStart = at + 7;
  else if (www) bodyStart = at + 4;
  else return -1;
  // GFM's boundary rules: a protocol link may follow anything but an ASCII
  // letter, a `www.` link only whitespace or one of `(*_~[]`. An unescaped `[`
  // right before opens a link label, and the renderer finds no literal
  // autolinks after an unclosed label, so it is never a boundary.
  if (prev === '[' && md[at - 2] !== '\\') return -1;
  if (www ? !/[\s(*_~[\]]/.test(prev) : /[A-Za-z]/.test(prev)) return -1;
  // A scheme with no domain after it is not a link.
  if (!www && !/[A-Za-z0-9]/.test(md[bodyStart] ?? '')) return -1;
  let end = bodyStart;
  while (end < md.length && !/[\s<]/.test(md[end])) end++;
  for (;;) {
    const run = md.slice(at, end);
    const entity = /&[A-Za-z0-9]+;$/.exec(run);
    if (/[?!.,:*_~]$/.test(run)) end--;
    else if (entity) end -= entity[0].length;
    else if (
      run.endsWith(')') &&
      (run.match(/\)/g) ?? []).length > (run.match(/\(/g) ?? []).length
    ) {
      end--;
    } else break;
  }
  return end;
}

/**
 * Where a heading's text starts when an ATX heading marker begins at `pos`:
 * one to six `#` followed by a space, a tab or the end of the line, plus that
 * one space or tab. -1 when the hashes are prose, as in `#124` or `#######`.
 */
function headingTextStart(md: string, pos: number): number {
  let end = pos;
  while (end < md.length && md[end] === '#') end++;
  const hashes = end - pos;
  if (hashes < 1 || hashes > 6) return -1;
  if (end === md.length || md[end] === '\n') return end;
  if (md[end] === ' ' || md[end] === '\t') return end + 1;
  return -1;
}

/**
 * Strip inline markdown formatting (**, *, __, `, ~~) and block-level markers
 * (# headings, - lists, 1. lists) to produce plain text that matches rendered output.
 * Character references in prose (`&amp;`, `&#39;`) are decoded the way the
 * renderer decodes them; each unit they emit maps back to the reference's `&`.
 * Returns a position map to convert plain-text offsets back to clean-markdown offsets.
 */
export function stripInlineFormatting(md: string): StrippedText {
  if (md.length < DOCUMENT_MEMO_MIN_LENGTH) return computeStrippedText(md);
  const cached = strippedTextMemo.get(md);
  if (cached) {
    // Most recently used goes last, so the oldest is evicted first.
    strippedTextMemo.delete(md);
    strippedTextMemo.set(md, cached);
    return cached;
  }
  const stripped = computeStrippedText(md);
  if (strippedTextMemo.size >= STRIPPED_TEXT_MEMO_SIZE) {
    strippedTextMemo.delete(strippedTextMemo.keys().next().value as string);
  }
  strippedTextMemo.set(md, stripped);
  return stripped;
}

/** Plain text that matches rendered output, with maps to and from the source. */
export interface StrippedText {
  plain: string;
  toCleanOffset: (off: number) => number;
  toPlainOffset: (cleanOff: number) => number;
}

// Every selection is checked for placement against the whole document, and
// detection, the viewer and the diagram view each strip the same text again.
// The result is never mutated, so callers share one per document. Kept to a
// few entries: each holds a source map as long as the document.
const strippedTextMemo = new Map<string, StrippedText>();
const STRIPPED_TEXT_MEMO_SIZE = 4;

/**
 * The per-character guess at an emphasis delimiter: any `*` or `_` that is not
 * between two spaces, or an `_` between two word characters. It cannot know
 * whether the character pairs, so it drops literal ones too (`hosts/*`); it
 * is only used for a quote that may stop partway through emphasis, where the
 * pairing the renderer saw is not in the text at all.
 */
function looksLikeEmphasisMark(md: string, i: number): boolean {
  const prev = i > 0 ? md[i - 1] : ' ';
  const next = i < md.length - 1 ? md[i + 1] : ' ';
  const spaceFlanked = /\s/.test(prev) && /\s/.test(next);
  const intraWordUnderscore = md[i] === '_' && /\w/.test(prev) && /\w/.test(next);
  return !spaceFlanked && !intraWordUnderscore;
}

/**
 * The plain readings of an anchor that may quote markdown, as an agent copying
 * raw source writes them, for matching against a document's plain text. The
 * first is how the renderer shows the anchor; the second drops every `*`, `_`
 * and `~~` that looks like formatting, for a quote that starts or stops inside
 * emphasis or strikethrough (`**Status: draft`), which no parse of the quote
 * alone can pair. A quote of table rows is read once more as their cells: on
 * the page there are no pipes and no delimiter row.
 * Any of them may equal the anchor itself.
 */
export function stripAnchorFormatting(anchor: string): string[] {
  const strips = [(md: string) => stripInlineFormatting(md).plain];
  if (/[*_~]/.test(anchor)) strips.push((md) => computeStrippedText(md, 'guess').plain);
  const readings = strips.map((strip) => strip(anchor));
  if (anchor.includes('|')) readings.push(...strips.map((strip) => readRows(anchor, strip)));
  // A diagram's label as its source spells it (`Tom #amp; Jerry`).
  if (/#\w+;/.test(anchor)) readings.push(...readings.map(decodeDiagramText));
  return [...new Set(readings)];
}

const DELIMITER_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** The plain text of a quote that may hold table rows: each row as its cells,
 *  the pipes between them gone and one escaped inside a cell plain. */
function readRows(quote: string, strip: (md: string) => string): string {
  const out: string[] = [];
  let prose: string[] = [];
  const endProse = () => {
    if (prose.length > 0) out.push(strip(prose.join('\n')));
    prose = [];
  };
  for (const line of quote.split('\n')) {
    if (!line.includes('|')) {
      prose.push(line);
      continue;
    }
    endProse();
    if (DELIMITER_ROW.test(line)) continue;
    const cells = line.replace(/\\.|\|/g, (m) => (m === '|' ? ' ' : m === '\\|' ? '|' : m));
    // Not the start of a line, where a cell's `1. ` would be a list's.
    out.push(strip(`. ${cells.trim()}`).slice(2));
  }
  endProse();
  return out.join('\n');
}

/**
 * Plain text of the source range [from, to) of a document, stripped on its own
 * but with the pairing the renderer found in the whole document: a `**` that
 * closes on a later line is still a delimiter, and a code span the range cuts
 * is read whole.
 */
function stripRangeInDocument(cleanMarkdown: string, from: number, to: number): string {
  const spans = getInlineCodeRanges(cleanMarkdown).filter((s) => s.start < to && s.end > from);
  // In document order, and none inside another.
  const start = Math.min(from, spans[0]?.start ?? from);
  const end = Math.max(to, spans[spans.length - 1]?.end ?? to);
  const marks = new Set<number>();
  for (const m of getFormattingMarks(cleanMarkdown)) {
    if (m >= start && m < end) marks.add(m - start);
  }
  const { plain, toPlainOffset } = computeStrippedText(cleanMarkdown.slice(start, end), {
    marks,
    codeSpans: spans.map((s) => ({ ...s, start: s.start - start, end: s.end - start })),
  });
  return plain.slice(toPlainOffset(from - start), toPlainOffset(to - start));
}

/**
 * Which syntax characters the renderer hides: `'parse'` reads them off the
 * renderer's parse (see ParsedText.formattingMarks), `'guess'` judges each
 * `*`, `_` and `~~` on its own (looksLikeEmphasisMark). A piece of a document
 * can't be parsed on its own, so it brings the hidden offsets and the code
 * spans the document's parse has there.
 */
type EmphasisMarks =
  | 'parse'
  | 'guess'
  | { marks: ReadonlySet<number>; codeSpans: readonly ParsedInlineCode[] };

/** Whether only a quote's or a list item's marks come before `at` on its line. */
function opensLine(md: string, at: number): boolean {
  const line = md.slice(md.lastIndexOf('\n', at - 1) + 1, at);
  return /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?$/.test(line);
}

/** Whether the fence at the line start `at` holds a diagram the page draws, and
 *  not one it shows as code: extractMermaidSources' rule (useMermaidRenderer.ts). */
function opensDiagram(md: string, at: number): boolean {
  const fence = /```mermaid\s*\n[\s\S]*?^```\s*$/my;
  fence.lastIndex = at;
  return fence.test(md);
}

function computeStrippedText(md: string, emphasis: EmphasisMarks = 'parse'): StrippedText {
  const formattingMarks =
    emphasis === 'parse' ? getFormattingMarks(md) : emphasis === 'guess' ? null : emphasis.marks;
  const map: number[] = [];
  let plain = '';
  let i = 0;
  const len = md.length;
  const atLineStart = (pos: number) => pos === 0 || md[pos - 1] === '\n';

  // Track pending link URL skip: when we see [text](url), we skip [,
  // process text normally, then skip ](url) when we reach the ].
  let pendingLinkSkipAt = -1;
  let pendingLinkSkipTo = -1;

  // Pre-scan reference link definitions. Used later to recognize shortcut
  // reference links like `[the docs]` whose label has a matching `[the docs]: url`
  // definition elsewhere in the doc — remark-gfm renders these without
  // brackets, but a literal `[Note]` with no definition stays bracketed,
  // so we only strip when we know there's a real label.
  const refLabels = new Set<string>();
  const normalizeRefLabel = (label: string) => label.replace(/\s+/g, ' ').trim().toLowerCase();
  const REF_DEF_RE =
    /(?:^|\n)\[([^\n\]]+)\]:[ \t]+(?:<[^<>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*(?=\n|$)/g;
  for (let m: RegExpExecArray | null; (m = REF_DEF_RE.exec(md)) !== null; ) {
    refLabels.add(normalizeRefLabel(m[1]));
  }

  const codeSpans = new Map<number, ParsedInlineCode>();
  const parsedSpans = typeof emphasis === 'string' ? getInlineCodeRanges(md) : emphasis.codeSpans;
  for (const r of parsedSpans) codeSpans.set(r.start, r);

  // Character references decode in prose only. Frontmatter and HTML comment
  // bodies are shown literally, so references there stay as written. The
  // comment ranges use the exclusions insertComment uses, so a `<!--` inside
  // code or frontmatter is not taken for a comment running to the end.
  const literalRanges: CodeBlockRange[] = [];
  const hasReferences = md.includes('&');
  if (hasReferences) {
    const frontmatter = getFrontmatterRange(md);
    const nonHtmlRegions = [
      ...getCodeBlockRanges(md),
      ...getParsedCode(md).blocks,
      ...(frontmatter ? [frontmatter] : []),
      ...getInlineCodeRanges(md),
    ];
    if (frontmatter) literalRanges.push(frontmatter);
    // Code blocks the fence branch below never sees, because they don't start
    // at a raw line start: nested in a blockquote or a list item.
    literalRanges.push(...getParsedCode(md).blocks);
    literalRanges.push(...getHtmlCommentRanges(md, nonHtmlRegions));
  }
  // Source end of each decoded reference, keyed by its `&`, for toPlainOffset.
  const referenceEnds = new Map<number, number>();
  // References before this offset sit inside a bare autolink and stay literal.
  let autolinkEnd = -1;

  while (i < len) {
    // Handle pending link URL skip: we reached ], jump past ](url)
    if (pendingLinkSkipAt !== -1 && i >= pendingLinkSkipAt) {
      i = pendingLinkSkipTo;
      pendingLinkSkipAt = -1;
      pendingLinkSkipTo = -1;
      continue;
    }

    // Backslash escapes (CommonMark): `\` + ASCII punctuation drops the
    // backslash and emits the next char as literal text — bypassing all
    // downstream handlers so `\*` doesn't trigger emphasis stripping, `\[`
    // doesn't trigger link parsing, etc. `\` + `\n` is a hard line break;
    // drop the backslash and let the newline pass through normally.
    if (md[i] === '\\' && i + 1 < len) {
      const nx = md[i + 1];
      if (nx === '\n') {
        i++;
        continue;
      }
      if (/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(nx)) {
        // Map the character to its backslash: a marker placed at the
        // character's own offset would land between the backslash and what it
        // escapes, turning the escape into a literal backslash.
        map.push(i);
        plain += nx;
        i += 2;
        continue;
      }
    }

    // Inline code spans: the rendered text is the content verbatim, so
    // emphasis, escapes and links inside it must not be interpreted. The range
    // comes from the same parser the renderer uses and includes the backtick
    // delimiters; stray backticks outside any range fall through to the
    // "backticks are formatting" branch below.
    const codeSpan = codeSpans.get(i);
    if (codeSpan !== undefined) {
      const codeSpanEnd = codeSpan.end;
      let open = i;
      while (open < codeSpanEnd && md[open] === '`') open++;
      const delimLen = open - i;
      let from = open;
      let to = codeSpanEnd - delimLen;
      // CommonMark: when the content both starts and ends with a space (or
      // line ending) and is not all spaces, one of each is padding.
      const isPad = (c: string) => c === ' ' || c === '\n';
      if (
        to - from >= 2 &&
        isPad(md[from]) &&
        isPad(md[to - 1]) &&
        md.slice(from, to).trim() !== ''
      ) {
        from++;
        to--;
      }
      for (let k = from; k < to; k++) {
        // A span inside a blockquote continues on lines that start with the
        // quote prefix, which is container syntax, not code content.
        if (k > from && md[k - 1] === '\n' && md[k] === '>') {
          while (k < to && md[k] === '>') {
            k++;
            if (k < to && md[k] === ' ') k++;
          }
          if (k >= to) break;
        }
        // In a table cell the renderer unescapes `\|` inside code, reading
        // escape pairs left to right, so `\\` stays as written and only the
        // pipe loses its backslash. The pipe maps to the backslash, as the
        // escape branch above does.
        if (codeSpan.inTable && md[k] === '\\' && k + 1 < to) {
          if (md[k + 1] === '|') {
            map.push(k);
            plain += '|';
            k++;
            continue;
          }
          if (md[k + 1] === '\\') {
            map.push(k, k + 1);
            plain += '\\\\';
            k++;
            continue;
          }
        }
        map.push(k);
        plain += md[k];
      }
      i = codeSpanEnd;
      continue;
    }

    // Fenced code blocks: skip fence lines, keep content as-is
    if (atLineStart(i) && (md[i] === '`' || md[i] === '~')) {
      const fenceChar = md[i];
      let fenceEnd = i;
      while (fenceEnd < len && md[fenceEnd] === fenceChar) fenceEnd++;
      const fenceLen = fenceEnd - i;
      if (fenceLen >= 3) {
        // Skip the opening fence line (markers + info string + newline)
        while (fenceEnd < len && md[fenceEnd] !== '\n') fenceEnd++;
        const isDiagram = opensDiagram(md, i);
        if (fenceEnd < len) fenceEnd++;
        i = fenceEnd;
        // Process content until closing fence — add as-is (no formatting stripping)
        while (i < len) {
          // But for a diagram's own spelling of a character, which it draws.
          const ref = isDiagram ? decodeDiagramReferenceAt(md, i) : null;
          if (ref) {
            for (let u = 0; u < ref.text.length; u++) map.push(i);
            plain += ref.text;
            referenceEnds.set(i, ref.end);
            i = ref.end;
            continue;
          }
          if (atLineStart(i) && md[i] === fenceChar) {
            let closeEnd = i;
            while (closeEnd < len && md[closeEnd] === fenceChar) closeEnd++;
            if (closeEnd - i >= fenceLen) {
              // Skip closing fence line
              while (closeEnd < len && md[closeEnd] !== '\n') closeEnd++;
              if (closeEnd < len) closeEnd++;
              i = closeEnd;
              break;
            }
          }
          map.push(i);
          plain += md[i];
          i++;
        }
        continue;
      }
    }

    // Indented code blocks: 4+ leading spaces (or a tab) at line start,
    // preceded by a blank line or doc start. Per CommonMark these render
    // as <pre><code> with content preserved verbatim — list/heading/
    // emphasis stripping must not run on these lines, otherwise an anchor
    // on rendered code text like `- literal item` gets flagged because we
    // wrongly stripped the `- ` as a list marker.
    if (atLineStart(i)) {
      let leadSpaces = 0;
      while (i + leadSpaces < len && md[i + leadSpaces] === ' ') leadSpaces++;
      const tabIndent = leadSpaces === 0 && md[i] === '\t';
      if (leadSpaces >= 4 || tabIndent) {
        // Previous line must be blank (or this must be the doc start).
        // Inside a list item, indented continuation looks identical but
        // is not a code block — accepting that misclassification here is
        // benign (line is preserved verbatim, anchors still substring-match).
        let prevBlank = i === 0;
        if (i > 0) {
          let q = i - 2; // skip the '\n' at i-1
          let allWs = true;
          while (q >= 0 && md[q] !== '\n') {
            if (md[q] !== ' ' && md[q] !== '\t') {
              allWs = false;
              break;
            }
            q--;
          }
          prevBlank = allWs;
        }
        if (prevBlank) {
          // Consume consecutive 4+-indented (or tab-indented) lines verbatim.
          while (i < len) {
            let li = 0;
            while (i + li < len && md[i + li] === ' ') li++;
            const lt = li === 0 && md[i] === '\t';
            if (!(li >= 4 || lt)) break;
            while (i < len && md[i] !== '\n') {
              map.push(i);
              plain += md[i];
              i++;
            }
            if (i < len) {
              map.push(i);
              plain += md[i];
              i++;
            }
          }
          continue;
        }
      }
    }

    // Reference link definition at line start: `[ref]: url` (rest of the
    // line). DOM doesn't render these at all, so drop the whole line.
    // The content after `:` must look URL-like (a single non-whitespace
    // destination plus an optional quoted/parenthesized title) — otherwise
    // a normal sentence that happens to start with `[Word]:` would be
    // silently dropped.
    if (atLineStart(i) && md[i] === '[') {
      const cb = md.indexOf(']', i + 1);
      if (cb !== -1 && cb + 1 < len && md[cb + 1] === ':') {
        const label = md.slice(i + 1, cb);
        // A note of one word (`[^1]: Yes`) is no link's definition.
        const isNote = /^\^\S+$/.test(label);
        if (label.length > 0 && !label.includes('\n') && !isNote) {
          const eol = md.indexOf('\n', cb + 2);
          const after = md.slice(cb + 2, eol === -1 ? len : eol);
          // dest = <...> or non-whitespace URL chars; title is optional
          if (
            /^[ \t]+(?:<[^<>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/.test(
              after,
            )
          ) {
            i = eol === -1 ? len : eol + 1;
            continue;
          }
        }
      }
    }

    // Footnote reference: [^id] → drop entirely. The page draws a number for
    // it, which is not the document's text either (FOOTNOTE_EXTRAS_SELECTOR in
    // visible-text.ts), so what is left is the prose around it on both sides.
    if (md[i] === '[' && md[i + 1] === '^') {
      const cb = md.indexOf(']', i + 2);
      if (cb !== -1) {
        const id = md.slice(i + 2, cb);
        if (id.length > 0 && !id.includes('\n') && !id.includes('[')) {
          const opensNote = md[cb + 1] === ':' && !/\s/.test(id) && opensLine(md, i);
          i = cb + 1;
          // The note itself, `[^id]: text`: only its text is drawn.
          if (opensNote) {
            i++;
            while (md[i] === ' ' || md[i] === '\t') i++;
          }
          continue;
        }
      }
    }

    // Markdown images: ![alt](url) → skip entirely (no text content in rendered DOM)
    if (md[i] === '!' && i + 1 < len && md[i + 1] === '[') {
      const cb = md.indexOf(']', i + 2);
      if (cb !== -1 && cb + 1 < len && md[cb + 1] === '(') {
        const cp = md.indexOf(')', cb + 2);
        if (cp !== -1) {
          i = cp + 1;
          continue;
        }
      }
    }

    // Markdown links: [text](url) → skip [ and ](url), keep text
    if (md[i] === '[' && pendingLinkSkipAt === -1) {
      const cb = md.indexOf(']', i + 1);
      if (cb !== -1 && cb + 1 < len && md[cb + 1] === '(') {
        const cp = md.indexOf(')', cb + 2);
        if (cp !== -1) {
          pendingLinkSkipAt = cb;
          pendingLinkSkipTo = cp + 1;
          i++; // skip '['
          continue;
        }
      }
    }

    // Reference-style link: [text][ref] → keep text, drop `[`, `]`, `[ref]`.
    // Distinct from `[text](url)` (handled above) and from footnote refs
    // `[^id]` (handled below — guarded by `md[i + 1] !== '^'`).
    if (md[i] === '[' && pendingLinkSkipAt === -1 && md[i + 1] !== '^') {
      const cb = md.indexOf(']', i + 1);
      if (cb !== -1 && cb + 1 < len && md[cb + 1] === '[') {
        const cp = md.indexOf(']', cb + 2);
        if (cp !== -1) {
          const ref = md.slice(cb + 2, cp);
          if (!ref.includes('\n') && !ref.includes('[')) {
            pendingLinkSkipAt = cb;
            pendingLinkSkipTo = cp + 1;
            i++;
            continue;
          }
        }
      }
    }

    // Shortcut reference link: bare `[text]` whose normalized label has a
    // matching `[text]: url` definition elsewhere. remark-gfm renders these
    // without the brackets, so we must drop them too. Requiring a known
    // label avoids stripping literal `[Note]` in prose.
    if (md[i] === '[' && pendingLinkSkipAt === -1 && md[i + 1] !== '^') {
      const cb = md.indexOf(']', i + 1);
      if (cb !== -1) {
        const next = cb + 1 < len ? md[cb + 1] : '';
        // Skip if a more specific bracket form follows — those are handled
        // by the link / reference-link / definition handlers above.
        if (next !== '(' && next !== '[' && next !== ':') {
          const text = md.slice(i + 1, cb);
          if (
            text.length > 0 &&
            !text.includes('\n') &&
            !text.includes('[') &&
            refLabels.has(normalizeRefLabel(text))
          ) {
            // Drop `[`, process text inline, drop `]` when we reach it.
            pendingLinkSkipAt = cb;
            pendingLinkSkipTo = cb + 1;
            i++;
            continue;
          }
        }
      }
    }

    // Angle-bracketed content: autolinks `<scheme://...>` / `<email@host>` and
    // inline HTML tags like `<br>`, `<sup>foo</sup>`, `<tag attr="x">`.
    // For autolinks, drop the angle brackets and keep the URL/email content.
    // For HTML tags, drop everything between `<` and `>`. The browser renders
    // both with the angle brackets removed from textContent.
    if (md[i] === '<') {
      const close = md.indexOf('>', i + 1);
      if (close !== -1) {
        const tag = md.slice(i, close + 1);
        if (!tag.includes('\n') && !tag.includes('<', 1)) {
          const inner = md.slice(i + 1, close);
          // Autolink: `<scheme:rest>` (covers `https://`, `mailto:`, `tel:`,
          // etc.) or `<user@host.tld>`.
          const isAutolink =
            /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+$/.test(inner) ||
            /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(inner);
          if (isAutolink) {
            for (let k = i + 1; k < close; k++) {
              map.push(k);
              plain += md[k];
            }
            i = close + 1;
            continue;
          }
          // HTML tag: opening (<tag>, <tag attr>), closing (</tag>), or
          // self-closing (<tag/>). Accept any content starting with an
          // optional `/` and an HTML name char — we already gated on a
          // matching `>` and no nested `<`.
          const isHtmlTag = /^\/?[a-zA-Z]/.test(inner);
          if (isHtmlTag) {
            i = close + 1;
            continue;
          }
        }
      }
    }

    // Blockquote markers at line start, possibly nested: `> ` or `> > `.
    // After consuming the blockquote prefix, also consume an immediately
    // following list marker, ordered-list marker, or heading marker. This
    // mirrors the dedicated list/heading blocks below — they gate on
    // atLineStart, which is no longer true after `> ` advances past a space.
    if (atLineStart(i) && md[i] === '>') {
      while (i < len && md[i] === '>') {
        i++;
        if (i < len && md[i] === ' ') i++;
      }
      // Allow indent before nested list/heading marker
      let j = i;
      while (j < len && (md[j] === ' ' || md[j] === '\t')) j++;
      if (
        j < len &&
        (md[j] === '-' || md[j] === '*' || md[j] === '+') &&
        j + 1 < len &&
        md[j + 1] === ' '
      ) {
        i = j + 2;
        // Optional task list checkbox: [ ], [x], [X] followed by space
        if (
          i + 3 < len &&
          md[i] === '[' &&
          (md[i + 1] === ' ' || md[i + 1] === 'x' || md[i + 1] === 'X') &&
          md[i + 2] === ']' &&
          md[i + 3] === ' '
        ) {
          i += 4;
        }
      } else if (j < len && /\d/.test(md[j])) {
        let k = j;
        while (k < len && /\d/.test(md[k])) k++;
        if (k < len && md[k] === '.' && k + 1 < len && md[k + 1] === ' ') {
          i = k + 2;
        }
      } else {
        const textStart = headingTextStart(md, j);
        if (textStart !== -1) i = textStart;
      }
      continue;
    }

    // Heading markers at line start
    if (atLineStart(i) && md[i] === '#') {
      const textStart = headingTextStart(md, i);
      if (textStart !== -1) {
        i = textStart;
        continue;
      }
    }

    // List markers at line start: - item, * item, + item, N. item.
    // Allow leading indent (any amount of spaces/tabs) so nested list items
    // are stripped — DOM textContent omits both the indent and the marker.
    if (atLineStart(i)) {
      let j = i;
      while (j < len && (md[j] === ' ' || md[j] === '\t')) j++;
      if (
        j < len &&
        (md[j] === '-' || md[j] === '*' || md[j] === '+') &&
        j + 1 < len &&
        md[j + 1] === ' '
      ) {
        i = j + 2;
        // Optional task list checkbox: [ ], [x], [X] followed by space
        if (
          i + 3 < len &&
          md[i] === '[' &&
          (md[i + 1] === ' ' || md[i + 1] === 'x' || md[i + 1] === 'X') &&
          md[i + 2] === ']' &&
          md[i + 3] === ' '
        ) {
          i += 4;
        }
        continue;
      }
      if (j < len && /\d/.test(md[j])) {
        let k = j;
        while (k < len && /\d/.test(md[k])) k++;
        if (k < len && md[k] === '.' && k + 1 < len && md[k + 1] === ' ') {
          i = k + 2;
          continue;
        }
      }
    }

    // Syntax the renderer hides: paired emphasis and strikethrough delimiters,
    // and list markers the line-start branches above did not consume.
    if (formattingMarks) {
      if (formattingMarks.has(i)) {
        i++;
        continue;
      }
    } else if ((md[i] === '*' || md[i] === '_') && looksLikeEmphasisMark(md, i)) {
      i++;
      continue;
    }

    // Backticks are always formatting.
    if (md[i] === '`') {
      i++;
      continue;
    }

    // Without the parse, a single tilde is taken for text (a ~/docs path) and
    // a double one for strikethrough.
    if (!formattingMarks && md[i] === '~' && md[i + 1] === '~') {
      i += 2;
      continue;
    }

    // A bare autolink's references stay literal. Link labels are prose to the
    // renderer, so a URL written as a label still decodes. Without an `&` in
    // the text there are no references, so the scan is skipped.
    if (hasReferences && i >= autolinkEnd && pendingLinkSkipAt === -1 && /[hHwW]/.test(md[i])) {
      const end = bareAutolinkEnd(md, i);
      if (end !== -1) autolinkEnd = end;
    }

    // Character references: the decoded text is plain text, never reread as
    // markdown. Every UTF-16 unit it emits maps to the `&`, so a marker for
    // text starting there lands before the whole reference.
    if (md[i] === '&' && i >= autolinkEnd && !isInsideCodeBlock(i, literalRanges)) {
      const ref = decodeCharacterReferenceAt(md, i);
      if (ref) {
        for (let u = 0; u < ref.text.length; u++) map.push(i);
        plain += ref.text;
        referenceEnds.set(i, ref.end);
        i = ref.end;
        continue;
      }
    }

    map.push(i);
    plain += md[i];
    i++;
  }

  return {
    plain,
    toCleanOffset: (off: number) => (off >= map.length ? md.length : map[off]),
    toPlainOffset: (cleanOff: number) => {
      // Lower bound: the first plain index whose source offset is >= cleanOff,
      // or plain.length when every emitted character comes before it.
      let lo = 0;
      let hi = map.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (map[mid] < cleanOff) lo = mid + 1;
        else hi = mid;
      }
      // An offset inside a reference belongs to the reference's first unit.
      if (lo > 0) {
        const refStart = map[lo - 1];
        const refEnd = referenceEnds.get(refStart);
        if (refEnd !== undefined && cleanOff < refEnd) {
          lo--;
          while (lo > 0 && map[lo - 1] === refStart) lo--;
        }
      }
      return lo;
    },
  };
}

/**
 * Structural markdown that can sit between two words of an anchor without the
 * anchored text having changed: list bullets, blockquote arrows, heading
 * hashes, and a table's delimiter row. Anchors are captured from rendered
 * text, where none of this is visible, so a selection crossing table cells or
 * block boundaries has to be recognized in the source too.
 *
 * These characters are only structural at a line start, so they are skipped
 * only once the gap between two parts has crossed a newline. Skipping them
 * mid-line would read visible punctuation as invisible markup and report
 * "alpha beta" as still present in "alpha: beta", which is a genuine edit the
 * viewer's own matcher would not follow — the comment would lose its highlight
 * without ever being flagged for re-anchoring.
 */
const LINE_START_SCAFFOLDING = /[>#+*:=-]/;

/**
 * The one piece of structure that is legitimately mid-line: a table's cell
 * separator. Rendered text shows cells side by side with no pipe.
 */
const CELL_SEPARATOR = '|';

function skipWhitespace(text: string, from: number): number {
  let pos = from;
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  return pos;
}

/**
 * Position just past `part` when it can be reached from `from` across nothing
 * but whitespace and structural markdown, or null when it cannot. Each
 * character is consumed one at a time and the part is retried at every
 * resulting position, so a part that itself opens with one of those characters
 * ("-20%") still matches.
 */
function advancePastPart(text: string, from: number, part: string): number | null {
  let pos = skipWhitespace(text, from);
  let crossedNewline = text.slice(from, pos).includes('\n');
  for (;;) {
    if (text.startsWith(part, pos)) return pos + part.length;
    if (pos >= text.length) return null;
    const char = text[pos];
    const structural =
      char === CELL_SEPARATOR || (crossedNewline && LINE_START_SCAFFOLDING.test(char));
    if (!structural) return null;
    const next = skipWhitespace(text, pos + 1);
    if (text.slice(pos + 1, next).includes('\n')) crossedNewline = true;
    pos = next;
  }
}

/**
 * Check if ordered parts appear contiguously in text, separated only by
 * whitespace and structural markdown. Used for flexible anchor detection when
 * exact string match fails.
 */
function partsAppearContiguously(text: string, parts: string[]): boolean {
  return findParts(text, parts, 0) !== null;
}

/** The first place at or after `from` where partsAppearContiguously finds them. */
function findParts(text: string, parts: string[], from: number): CodeBlockRange | null {
  let searchFrom = from;
  while (searchFrom < text.length) {
    const firstIdx = text.indexOf(parts[0], searchFrom);
    if (firstIdx === -1) return null;
    let pos = firstIdx + parts[0].length;
    let matched = true;
    for (let i = 1; i < parts.length; i++) {
      const next = advancePastPart(text, pos, parts[i]);
      if (next === null) {
        matched = false;
        break;
      }
      pos = next;
    }
    if (matched) return { start: firstIdx, end: pos };
    searchFrom = firstIdx + 1;
  }
  return null;
}

/** Every place in the plain text where anchorResolves finds the anchor. */
export function findAnchorCopies(plain: string, anchor: string): CodeBlockRange[] {
  const copies = new Map<number, CodeBlockRange>();
  for (const reading of new Set([anchor, ...stripAnchorFormatting(anchor)])) {
    // `1. Goals` without its number is no second copy of it.
    const others = [...copies.values()].sort((a, b) => a.start - b.start);
    let next = 0;
    let reaches = 0;
    const inOther = (c: CodeBlockRange) => {
      for (; next < others.length && others[next].start <= c.start; next++)
        reaches = Math.max(reaches, others[next].end);
      return c.end <= reaches;
    };
    const parts = reading.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    let copy = findParts(plain, parts, 0);
    while (copy) {
      if (!inOther(copy)) copies.set(copy.start, copy);
      copy = findParts(plain, parts, copy.start + 1);
    }
  }
  return [...copies.values()];
}

/**
 * Extract visible text labels from mermaid code blocks.
 * Mermaid nodes use shapes like A[text], A(text), A{text}, A([text]), A((text)).
 * Edge labels use |text| or -->|text|. We concatenate all labels so anchor text
 * from rendered SVG can be matched against them.
 *
 * Note: labels are joined with spaces, so `partsAppearContiguously` can match
 * anchors that span adjacent node labels (e.g. "Add Admin" across two nodes).
 * This is intentional — rendered SVG text flows continuously.
 */
export function extractMermaidText(cleanMarkdown: string): string {
  if (!/^```mermaid\s*$/m.test(cleanMarkdown)) return '';
  const mermaidRegex = /^```mermaid\s*\n([\s\S]*?)^```\s*$/gm;
  const labels: string[] = [];
  let match;
  while ((match = mermaidRegex.exec(cleanMarkdown)) !== null) {
    const source = match[1];
    // Flowchart node labels: text inside [...], (...), {...}
    // eslint-disable-next-line no-useless-escape
    const nodeRegex = /[\[({]([^\])}]+)[\])}]/g;
    let nodeMatch;
    while ((nodeMatch = nodeRegex.exec(source)) !== null) {
      labels.push(nodeMatch[1].trim());
    }
    // Flowchart edge labels: |text|
    const edgeRegex = /\|([^|]+)\|/g;
    let edgeMatch;
    while ((edgeMatch = edgeRegex.exec(source)) !== null) {
      labels.push(edgeMatch[1].trim());
    }
    // Sequence diagram: `participant X as Label` / `actor X as Label` use the
    // alias as the visible label; bare `participant X` falls back to X itself.
    const participantRegex = /^\s*(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?\s*$/gm;
    let pMatch;
    while ((pMatch = participantRegex.exec(source)) !== null) {
      labels.push((pMatch[2] ?? pMatch[1]).trim());
    }
    // Sequence diagram messages: `A -> B : Some text`, `A ->> B : ...`, etc.
    // Captures the text after the colon. Arrow tokens supported: -> --> ->> -->>
    // -x --x -) --) and the "-)" / "-x" variants used for async signals.
    const messageRegex = /^\s*\S+\s*(?:-{1,2}>{1,2}|-{1,2}[x)])\s*\S+\s*:\s*(.+?)\s*$/gm;
    let mMatch;
    while ((mMatch = messageRegex.exec(source)) !== null) {
      labels.push(mMatch[1].trim());
    }
    // Sequence diagram notes: `Note over A,B: text` / `Note left of A: text` / `Note right of A: text`
    const noteRegex = /^\s*Note\s+(?:over|left of|right of)\s+[^\n:]+:\s*(.+?)\s*$/gim;
    let nMatch;
    while ((nMatch = noteRegex.exec(source)) !== null) {
      labels.push(nMatch[1].trim());
    }
  }
  return decodeDiagramText(labels.join(' '));
}

/**
 * Detect comments whose anchor text can no longer be found in the clean markdown.
 * Returns a set of comment IDs with missing anchors.
 * Parts must appear contiguously (with only whitespace between them) to count as found.
 */
/**
 * Comments in the order a reader meets them in the document.
 *
 * `cleanOffset` is the MARKER's position, which for an ordinary comment is
 * also its anchor's. Relocated markers break that: every marker pushed out of
 * one container parks on the same offset, so ordering by it alone falls back
 * to insertion order and two comments on two frontmatter fields are visited
 * bottom-up if they were written bottom-up. The rail stacks its cards by
 * measured DOM position and gets this right, so navigation that disagrees
 * contradicts the cards sitting in front of the user.
 *
 * Offsets decide as before; the anchor's own position only breaks ties, so
 * nothing changes for comments that were never relocated.
 */
export function orderCommentsByAnchor(cleanMarkdown: string, comments: MdComment[]): MdComment[] {
  const anchorPosition = (comment: MdComment): number => {
    if (comment.contextBefore) {
      const withContext = cleanMarkdown.indexOf(comment.contextBefore + comment.anchor);
      if (withContext !== -1) return withContext + comment.contextBefore.length;
    }
    // A recovered comment's stored anchor is by definition absent, so searching
    // for it can only fail and leave the tie-break inert. Its recovered text is
    // the string that actually sits in the document.
    const direct = cleanMarkdown.indexOf(displayAnchor(comment));
    return direct === -1 ? (comment.cleanOffset ?? 0) : direct;
  };
  // Where each comment's anchor actually is. A marker moved out of code sits
  // at the start of the list or quote around it (#136), possibly items ahead
  // of the code it belongs to, so the anchor is looked for from the marker to
  // the end of that top-level block. An ordinary marker is right before its
  // anchor, so this is its own offset or very near it.
  const { topLevel } = getParsedCode(cleanMarkdown);
  const sortKey = (comment: MdComment): number => {
    if (comment.wordsAt !== undefined) return comment.wordsAt;
    const offset = comment.cleanOffset ?? 0;
    const block = topLevel.find((b) => offset >= b.start && offset < b.end);
    if (!block) return offset;
    const found = cleanMarkdown.indexOf(displayAnchor(comment), offset);
    return found !== -1 && found < block.end ? found : offset;
  };
  return [...comments].sort(
    (a, b) => sortKey(a) - sortKey(b) || anchorPosition(a) - anchorPosition(b),
  );
}

/**
 * Whether an anchor string still resolves against the document.
 *
 * `plain` is the document with inline formatting stripped, because anchors
 * come from DOM textContent and carry no markdown markup like **, _, `, ~~.
 * `mermaidText` is the rendered label text of any mermaid blocks, because
 * anchors taken from a mermaid SVG will not match the raw source syntax.
 * Both are computed once by the caller and reused across comments.
 */
function anchorResolves(anchor: string, plain: string, mermaidText: string): boolean {
  // First try matching the raw anchor against the stripped file content
  // (the existing behavior that works for user-authored DOM-derived anchors).
  if (plain.includes(anchor)) return true;
  const parts = anchor.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return true;
  if (partsAppearContiguously(plain, parts)) return true;
  // Mermaid fallback for raw anchor
  if (
    mermaidText &&
    (mermaidText.includes(anchor) || partsAppearContiguously(mermaidText, parts))
  ) {
    return true;
  }

  // Secondary pass: strip inline formatting from the anchor too and retry.
  // Agent-authored anchors may contain markdown markup (e.g. `**Metric**: 30%`)
  // because the agent reads raw file content. Stripping symmetrically lets
  // these anchors match the plain-text file content.
  for (const anchorPlain of stripAnchorFormatting(anchor)) {
    if (anchorPlain === anchor) continue;
    if (plain.includes(anchorPlain)) return true;
    const strippedParts = anchorPlain.split(/\s+/).filter(Boolean);
    if (strippedParts.length > 0 && partsAppearContiguously(plain, strippedParts)) return true;
    if (
      mermaidText &&
      (mermaidText.includes(anchorPlain) || partsAppearContiguously(mermaidText, strippedParts))
    ) {
      return true;
    }
  }

  return false;
}

export interface DetectMissingAnchorsOptions {
  /**
   * Also check resolved comments. Off by default so the rail keeps flagging
   * only comments the reviewer can still act on, but the card badge turns it
   * on: an agent that rewrites the document while resolving comments detaches
   * resolved anchors just as thoroughly, and silently exempting them reports
   * all-clear on a review whose history no longer points anywhere.
   */
  includeResolved?: boolean;
}

export function detectMissingAnchors(
  cleanMarkdown: string,
  comments: MdComment[],
  options: DetectMissingAnchorsOptions = {},
): Set<string> {
  const missing = new Set<string>();
  const found = new Set<string>();
  const { plain } = stripInlineFormatting(cleanMarkdown);
  const mermaidText = extractMermaidText(cleanMarkdown);
  for (const c of comments) {
    if (!options.includeResolved && getEffectiveStatus(c) === 'resolved') continue;
    // Position recovery already found replacement text for this marker. The
    // comment is re-anchored, not orphaned, and carries its own badge.
    const placed =
      c.recoveredAnchor ||
      // With this, its words are in the document where it never was (#350).
      (!c.anchorElsewhere && anchorResolves(c.anchor, plain, mermaidText));
    (placed ? found : missing).add(c.id);
  }
  // Words copied with their marker have the comment twice. One of them is enough.
  for (const id of found) missing.delete(id);
  return missing;
}
