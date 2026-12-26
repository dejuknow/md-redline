import { Facet, type EditorState, type Text } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import { isHtmlCommentShown, type HtmlCommentVisibility } from '../markdown/pipeline';
import { frontmatterLines } from './frontmatter';
import { drawsNothing, htmlIslands } from './htmlIslands';

const SHOW_ALL: HtmlCommentVisibility = { renderHtmlComments: true, hiddenCommentPrefixes: [] };

/**
 * Which HTML comments the reading view shows (Settings), for the editor to
 * hide the same ones. Set by LiveEditor; with none set every comment but an
 * empty one shows, as with the setting on and no hidden prefixes.
 */
export const commentVisibility = Facet.define<HtmlCommentVisibility, HtmlCommentVisibility>({
  combine: (values) => values[0] ?? SHOW_ALL,
});

/**
 * An HTML comment the reading view does not show: one of the hidden
 * prefixes' directives, an empty `<!-- -->`, or any comment while Render
 * HTML comments is off. Or a link's definition (`[label]: address`) or raw
 * HTML with nothing to draw (`<a id="top"></a>`), which it never shows: hidden,
 * spaced and revealed as a comment is.
 */
export interface HiddenComment {
  /** The comment, `<!--` to `-->`, or the definition. */
  from: number;
  to: number;
  /** What the editor hides with it: the comment and the space beside it
   *  that would otherwise show as a double space, or every line of a block
   *  that holds nothing else. */
  hideFrom: number;
  hideTo: number;
  /** The lines that hold nothing but hidden comments (and a quote's `>`),
   *  as line numbers: they take no room of their own. Empty for a comment
   *  in a line of text. */
  lines: readonly number[];
  /** What the caret reveals it from, and the key it is revealed by: the
   *  hidden range, or the whole lines of a comment that has its own. */
  span: { from: number; to: number };
  /** Not a comment but raw HTML the page draws nothing for (htmlIslands.ts). */
  html?: boolean;
}

/** Each HTML comment in a run of text; a review marker is captured in group 1.
 *  `<!-->` and `<!--->` are whole ones. */
export const COMMENT_OR_MARKER = /(<!-- @comment\{.*?\} -->)|<!--(?:-?>|[\s\S]*?-->)/gs;

/** Blocks drawn as the reading view draws them (a widget) or kept as source:
 *  their comments are theirs. */
const VERBATIM = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'Table']);

/** Nothing but whitespace and a quote's marks. */
const BLANKISH = /^[\s>]*$/;

/**
 * The comments in the document the reading view hides, in order. Read off
 * the editor's own parse (lezer's CommentBlock and Comment nodes), so that
 * nothing in code, a table or an HTML block counts, and so the editor and
 * the decorations agree on what a comment is. Cached per parse and text.
 */
export function hiddenComments(state: EditorState, tree?: Tree): readonly HiddenComment[] {
  return found(state, tree).comments;
}

/**
 * Every hidden comment's own range, in order: hiddenComments' and those in a
 * table's cells, which its widget hides (the same settings) and a revealed
 * table shows as source. What edit-mode search skips.
 */
export function hiddenCommentRanges(
  state: EditorState,
  tree?: Tree,
): readonly { from: number; to: number }[] {
  return found(state, tree).ranges;
}

interface Found {
  comments: readonly HiddenComment[];
  ranges: readonly { from: number; to: number }[];
}

function found(state: EditorState, tree?: Tree): Found {
  const visibility = state.facet(commentVisibility);
  const doc = state.doc;
  const t = tree ?? ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  const hit = cache.get(t);
  if (hit && hit.doc === doc && hit.visibility === visibility) return hit.value;
  const value = doc.length && hasHidden(doc) ? compute(state, t, visibility) : NONE;
  cache.set(t, { doc, visibility, value });
  return value;
}

const NONE: Found = { comments: [], ranges: [] };

const cache = new WeakMap<Tree, { doc: Text; visibility: HtmlCommentVisibility; value: Found }>();

function hasHidden(doc: Text): boolean {
  // iter() yields each line on its own, and neither spans two.
  for (const iter = doc.iter(); !iter.next().done; )
    if (/<!--|\]:|^[ \t]*<[a-zA-Z/]/.test(iter.value)) return true;
  return false;
}

/** Whether `node` is a link's definition. A footnote's has a `^`, and its
 *  text shows. */
export function isDefinition(state: EditorState, node: { name: string; from: number }): boolean {
  return node.name === 'LinkReference' && state.sliceDoc(node.from, node.from + 2) !== '[^';
}

/** The comment's text as the reading view's parser gets it: a quote's `>`
 *  at the start of each later line is the quote's, not the comment's. */
function innerText(source: string, quoted: boolean): string {
  const inner = source.slice(4, -3);
  return quoted ? inner.replace(/\n[ \t]*(?:>[ \t]?)*/g, '\n') : inner;
}

function compute(state: EditorState, tree: Tree, visibility: HtmlCommentVisibility): Found {
  const doc = state.doc;
  const fm = frontmatterLines(doc);
  const fmEnd = fm ? doc.line(fm.to).to : -1;
  const out: HiddenComment[] = [];
  const tables: { from: number; to: number }[] = [];
  // Whether a space, or the line's start, comes before each hidden comment
  // and review marker, read past the ones straight before it (which take no
  // room): keyed by where it ends, so the next one reads it off in one step.
  const spaced = new Map<number, boolean>();
  const spacedAt = (pos: number): boolean => {
    const known = spaced.get(pos);
    if (known !== undefined) return known;
    const line = doc.lineAt(pos);
    if (pos === line.from) return true;
    const ch = state.sliceDoc(pos - 1, pos);
    if (ch === ' ' || ch === '\t') return true;
    // A quote's `>`, not the end of a comment the reader sees.
    if (ch !== '>' || (pos - 3 >= line.from && state.sliceDoc(pos - 3, pos) === '-->'))
      return false;
    return BLANKISH.test(state.sliceDoc(line.from, pos));
  };
  tree.iterate({
    enter: (n) => {
      if (n.to <= fmEnd) return false;
      if (n.name === 'Table') {
        if (n.from < fmEnd) return false;
        // A cell's comments are inline HTML, as the reading view reads them.
        const quoted = inQuote(n.node);
        tree.iterate({
          from: n.from,
          to: n.to,
          enter: (c) => {
            if (c.name !== 'Comment') return;
            const source = state.sliceDoc(c.from, c.to);
            if (!isHtmlCommentShown(innerText(source, quoted), visibility))
              tables.push({ from: c.from, to: c.to });
          },
        });
        return false;
      }
      if (VERBATIM.has(n.name)) return false;
      if (isDefinition(state, n)) {
        const first = doc.lineAt(n.from);
        const last = doc.lineAt(n.to);
        const lines: number[] = [];
        // Not the line of a list item that holds only this: its marker shows.
        const own = /^[ \t>]*$/.test(state.sliceDoc(first.from, n.from));
        for (let l = first.number + (own ? 0 : 1); l <= last.number; l++) lines.push(l);
        const span = { from: own ? first.from : n.from, to: last.to };
        out.push({ from: n.from, to: n.to, hideFrom: n.from, hideTo: last.to, lines, span });
        return false;
      }
      if (n.name !== 'CommentBlock' && n.name !== 'Comment') return;
      const node = n.node;
      if (n.from < fmEnd) return false;
      const quoted = inQuote(node);
      const source = state.sliceDoc(n.from, n.to);
      // The comments in it the reading view hides.
      const found: Spotted[] = [];
      for (const m of source.matchAll(COMMENT_OR_MARKER)) {
        const from = n.from + m.index;
        const to = from + m[0].length;
        // A review marker is the comment parser's, never shown.
        const marker = !!m[1];
        if (!marker && isHtmlCommentShown(innerText(m[0], quoted), visibility)) continue;
        const space = spacedAt(from);
        spaced.set(to, space);
        if (!marker) found.push({ from, to, spaced: space });
      }
      if (!found.length) return false;
      if (n.name === 'CommentBlock') out.push(...blockComments(state, node, found));
      else out.push(...found.map((c) => inlineComment(state, c)));
      return false;
    },
  });
  // Raw HTML the page draws nothing for.
  for (const { from, to } of htmlIslands(state, tree)) {
    if (from < fmEnd || !drawsNothing(state.sliceDoc(from, to), visibility)) continue;
    const first = doc.lineAt(from);
    const last = doc.lineAt(to);
    const lines: number[] = [];
    for (let l = first.number; l <= last.number; l++) lines.push(l);
    const span = { from: first.from, to: last.to };
    out.push({ from, to, hideFrom: from, hideTo: last.to, lines, span, html: true });
  }
  out.sort((a, b) => a.from - b.from);
  const ranges = [...out.map(({ from, to }) => ({ from, to })), ...tables];
  ranges.sort((a, b) => a.from - b.from);
  return { comments: out, ranges };
}

/** A hidden comment as found, and whether a space or the line's start comes
 *  before it (see spacedAt in compute). */
interface Spotted {
  from: number;
  to: number;
  spaced: boolean;
}

function inQuote(node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) if (p.name === 'Blockquote') return true;
  return false;
}

/**
 * The hidden comments of one comment block. The lines left with nothing but
 * them (and the review markers the reading view strips, and a quote's `>`)
 * are hidden whole and revealed together, as one; a comment beside text that
 * stays is hidden as in a line of text.
 */
function blockComments(state: EditorState, node: SyntaxNode, found: Spotted[]): HiddenComment[] {
  const doc = state.doc;
  const first = doc.lineAt(node.from).number;
  const last = doc.lineAt(node.to).number;
  // The block's text with the hidden comments and review markers taken out.
  let rest = '';
  let at = doc.line(first).from;
  for (const c of found) {
    rest += state.sliceDoc(at, c.from);
    at = c.to;
  }
  rest += state.sliceDoc(at, doc.line(last).to);
  rest = rest.replace(COMMENT_OR_MARKER, (m, marker) => (marker ? '' : m));
  if (!BLANKISH.test(rest)) return found.map((c) => inlineComment(state, c));
  const lines: number[] = [];
  for (let l = first; l <= last; l++) lines.push(l);
  const from = doc.line(first).from;
  const to = doc.line(last).to;
  return [
    {
      from: found[0].from,
      to: found[found.length - 1].to,
      hideFrom: found[0].from,
      hideTo: to,
      lines,
      span: { from, to },
    },
  ];
}

/**
 * A comment in a line of text. Hidden on its own, it would leave the spaces
 * on both sides of it, which the reading view runs together as one: so it
 * takes the space after it when there is one before it (or nothing but the
 * line's start), or at the end of its line the space before it too.
 */
function inlineComment(state: EditorState, c: Spotted): HiddenComment {
  const doc = state.doc;
  const endLine = doc.lineAt(c.to);
  const spaceAfter = spacesFrom(state, c.to, endLine.to);
  let hideFrom = c.from;
  let hideTo = c.to;
  if (c.to + spaceAfter === endLine.to) {
    // At the end of the line: its space, and after text the space right
    // before it.
    hideTo += spaceAfter;
    const raw = state.sliceDoc(doc.lineAt(c.from).from, c.from);
    if (!BLANKISH.test(raw)) hideFrom -= /[ \t]*$/.exec(raw)![0].length;
  } else if (c.spaced) {
    // Between two spaces, or at the text's start: the space after it. Hard
    // against a word (`Alpha<!-- x --> Bravo`), or a comment the reader
    // sees, the space after it is the only one between them, and stays.
    hideTo += spaceAfter;
  }
  return {
    from: c.from,
    to: c.to,
    hideFrom,
    hideTo,
    lines: [],
    span: { from: hideFrom, to: hideTo },
  };
}

/** How many spaces and tabs run from `from`, up to `to`: read a piece at a
 *  time, so a long line after a comment is not copied for each one. */
function spacesFrom(state: EditorState, from: number, to: number): number {
  let at = from;
  while (at < to) {
    const piece = state.sliceDoc(at, Math.min(to, at + 64));
    const run = /^[ \t]*/.exec(piece)![0].length;
    at += run;
    if (run < piece.length) break;
  }
  return at - from;
}

/** Whether `[from, to)` lies inside one of `hidden`'s hidden ranges. */
export function inHiddenComment(
  hidden: readonly HiddenComment[],
  from: number,
  to: number,
): HiddenComment | null {
  for (const h of hidden) {
    if (h.hideFrom > to) break;
    if (h.hideFrom <= from && to <= h.hideTo) return h;
  }
  return null;
}
