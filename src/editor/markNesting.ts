import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, Prec, type Range, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import type { Tree } from '@lezer/common';
import { markersIn } from './comments';
import { commentVisibility, hiddenCommentRanges } from './hiddenComments';
import { htmlElements } from './inlineText';
import { isUndefinedReference, linkTail } from './linkRefs';

/**
 * Puts a comment's highlight inside or around the code and links it is on, as
 * the reading view does (wrapInBlock in lib/wrap-marks.ts).
 *
 * A code chip has a fill and padding of its own. A highlight around the chip
 * is hidden behind that fill, and one that begins or ends inside it splits the
 * chip in two, each half with its own padding, so the words after it move. The
 * reading view puts the highlight inside the chip wherever it is on the chip
 * alone or on part of it, and around the chip only where it takes in the whole
 * chip and words beside it (the stylesheet then tints the chip). Each paragraph,
 * item or heading the highlight runs over is settled on its own.
 *
 * A link keeps its underline under a highlight that runs past it, and loses it
 * to the highlight's own where that is on the link's words alone. A highlight
 * cannot always go inside a link here (one of higher precedence breaks at the
 * widgets drawn in the text, an `&amp;` for one), so it gets a class instead.
 */
export const ON_LINK = 'cm-mark-on-link';

type Span = { from: number; to: number };

/** The blocks that hold a line of text. */
const TEXT_BLOCK = /^(?:Paragraph|Task|(?:ATX|Setext)Heading\d)$/;
const LINK = new Set(['Link', 'Autolink', 'URL']);
/** Syntax the page does not show. */
const SYNTAX = new Set([
  'EmphasisMark',
  'StrikethroughMark',
  'CodeMark',
  'LinkMark',
  'HTMLTag',
  'HeaderMark',
  'QuoteMark',
  'TaskMarker',
]);

interface Chip extends Span {
  /** What it reads, without the marks or tags at its ends. */
  text: Span;
}

interface Split {
  source: DecorationSet;
  /** The parse as stored when this was worked out: a later one may say more. */
  stored: Tree;
  outer: DecorationSet;
  inner: DecorationSet;
}

function split(state: EditorState, source: DecorationSet, chipsOnly: boolean): Split {
  const outer: Range<Decoration>[] = [];
  const inner: Range<Decoration>[] = [];
  if (source.size > 0) {
    // As far as the text's own look is drawn from (richTree), or a chip could
    // be drawn before the highlight on it knows of it.
    const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
    const unseen = [...(markersIn(state, 0, state.doc.length) ?? [])];
    unseen.push(...hiddenCommentRanges(state, tree));
    const elements = htmlElements(state, tree);
    for (const it = source.iter(); it.value; it.next()) {
      const { from, to, value } = it;
      const blocks: Span[] = [];
      tree.iterate({
        from,
        to,
        enter: (n) => {
          if (!TEXT_BLOCK.test(n.name)) return;
          if (n.from < to && n.to > from)
            blocks.push({ from: Math.max(from, n.from), to: Math.min(to, n.to) });
          return false;
        },
      });
      let at = from;
      for (const block of blocks) {
        if (block.from > at && !chipsOnly) outer.push(value.range(at, block.from));
        nest(state, tree, { unseen, elements }, value, block, outer, inner, chipsOnly);
        at = block.to;
      }
      if (to > at && !chipsOnly) outer.push(value.range(at, to));
    }
  }
  return {
    source,
    stored: syntaxTree(state),
    outer: Decoration.set(outer, true),
    inner: Decoration.set(inner, true),
  };
}

/** The marks for the part of a highlight in one block. */
function nest(
  state: EditorState,
  tree: Tree,
  known: { unseen: readonly Span[]; elements: ReturnType<typeof htmlElements> },
  mark: Decoration,
  { from, to }: Span,
  outer: Range<Decoration>[],
  inner: Range<Decoration>[],
  chipsOnly: boolean,
) {
  const touches = (s: Span) => s.from < to && s.to > from;
  const chips: Chip[] = [];
  const links: Span[] = [];
  const hidden: Span[] = [];
  tree.iterate({
    from,
    to,
    enter: ({ name, node }) => {
      if (SYNTAX.has(name)) {
        // The brackets of a reference to nothing are text.
        if (name !== 'LinkMark' || !node.parent || !isUndefinedReference(state, node.parent))
          hidden.push({ from: node.from, to: node.to });
      } else if (LINK.has(name) && !isUndefinedReference(state, node)) {
        links.push({ from: node.from, to: node.to });
        const tail = name === 'Link' && linkTail(node);
        if (tail) hidden.push(tail);
      } else if (name === 'InlineCode') {
        const [open, close] = [node.firstChild, node.lastChild];
        if (open && close)
          chips.push({ from: node.from, to: node.to, text: { from: open.to, to: close.from } });
      }
    },
  });
  for (const e of known.elements) {
    if (!e.text || !touches(e)) continue;
    if (e.tag === 'a') links.push(e);
    else if (e.tag === 'code' || e.tag === 'kbd')
      chips.push({ from: e.from, to: e.to, text: e.text });
  }
  chips.sort((a, b) => a.from - b.from || b.to - a.to);
  // (Those in a chip count to its ends, past the highlight's own.)
  const reach = chips.reduce(
    (r, c) => ({ from: Math.min(r.from, c.from), to: Math.max(r.to, c.to) }),
    { from, to },
  );
  for (const u of known.unseen) if (u.from < reach.to && u.to > reach.from) hidden.push(u);
  hidden.sort((a, b) => a.from - b.from);

  /** From the first to the last character shown in `a`..`b`, or null. */
  const shownIn = (a: number, b: number): Span | null => {
    let first = -1;
    let last = -1;
    const text = (x: number, y: number) => {
      if (y <= x) return;
      const s = state.sliceDoc(x, y);
      const lead = s.length - s.trimStart().length;
      if (lead === s.length) return;
      if (first < 0) first = x + lead;
      last = x + s.trimEnd().length;
    };
    let at = a;
    for (const h of hidden) {
      if (h.from >= b) break;
      text(at, Math.min(h.from, b));
      at = Math.max(at, h.to);
    }
    text(at, b);
    return first < 0 ? null : { from: first, to: last };
  };

  const shown = shownIn(from, to);
  if (!shown) return;
  const alone = (s: Span) => s.from <= shown.from && s.to >= shown.to;

  // The chips the highlight goes inside of, which cut the one around the rest.
  const cuts: Span[] = [];
  let [start, end, past] = [from, to, -1];
  for (const chip of chips) {
    // (One in another is part of it.)
    if (chip.from < past || !touches(chip)) continue;
    past = chip.to;
    const a = Math.max(from, chip.text.from);
    const b = Math.min(to, chip.text.to);
    const whole = !shownIn(chip.text.from, a) && !shownIn(b, chip.text.to);
    if (whole && !alone(chip)) {
      if (chipsOnly) outer.push(mark.range(chip.from, chip.to));
      // Around all of the chip, its hidden backticks too, or it splits there.
      start = Math.min(start, chip.from);
      end = Math.max(end, chip.to);
      continue;
    }
    cuts.push(chip);
    if (b > a && !chipsOnly) inner.push(mark.range(a, b));
  }
  if (chipsOnly) return;
  const around = links.some(alone)
    ? Decoration.mark({ ...mark.spec, class: `${mark.spec.class} ${ON_LINK}` })
    : mark;
  let at = start;
  for (const cut of [...cuts, { from: end, to: end }]) {
    // Not where nothing shows before the first chip or after the last.
    if (cut.from > at && (!cuts.length || (cut.from > shown.from && at < shown.to)))
      outer.push(around.range(at, cut.from));
    at = Math.max(at, cut.to);
  }
}

/**
 * Draws the marks `source` reads from the state, nested as above. With
 * `chipsOnly`, only those around a whole chip: the rest is painted by a
 * highlight, which can't reach the chip's padding.
 */
export function nestedMarks(
  source: (state: EditorState) => DecorationSet,
  { chipsOnly = false } = {},
): Extension {
  return StateField.define<Split>({
    create: (state) => split(state, source(state), chipsOnly),
    update(value, tr) {
      const marks = source(tr.state);
      const same =
        marks === value.source &&
        (marks.size === 0 ||
          (!tr.docChanged &&
            syntaxTree(tr.state) === value.stored &&
            tr.state.facet(commentVisibility) === tr.startState.facet(commentVisibility)));
      return same ? value : split(tr.state, marks, chipsOnly);
    },
    provide: (f) => [
      EditorView.decorations.from(f, (v) => v.outer),
      // (Of two marks on the same text the one of higher precedence is inside.)
      Prec.high(EditorView.decorations.from(f, (v) => v.inner)),
    ],
  });
}
