import {
  Facet,
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { markerRanges, type Span } from './comments';
import { commentVisibility, hiddenCommentRanges } from './hiddenComments';
import { frontmatterLines } from './frontmatter';
import { islandTags } from './htmlIslands';
import { characterReferences, decodeEntity, htmlElements } from './inlineText';
import { footnoteMark, isUndefinedReference, linkTail } from './linkRefs';
import type { SyntaxNode, Tree } from '@lezer/common';
import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language';
import { isHtmlCommentShown } from '../markdown/pipeline';
import { textMatches } from '../lib/search-highlight';

export interface SearchConfig {
  query: string;
  activeIndex: number;
}

export const searchConfig = Facet.define<SearchConfig, SearchConfig>({
  combine: (v) => v[0] ?? { query: '', activeIndex: -1 },
});

/** Source drawn as other text, or, where `text` is empty, not at all. */
export type Swap = Span & { text: string };

/** The matches in `source` read with each of `swaps` (in order, apart from
 *  each other) as its text. One that takes a swap in covers its whole source. */
function scan(source: string, query: string, swaps: readonly Swap[]): Span[] {
  let text = '';
  let read = 0;
  // Where each swap landed in `text`.
  const at = swaps.map((s) => {
    text += source.slice(read, s.from);
    const from = text.length;
    text += s.text;
    read = s.to;
    return from;
  });
  text += source.slice(read);
  // The swap `pos` is in or past; matches come in order, so it only moves
  // forward.
  let i = -1;
  const inSource = (pos: number, end: boolean) => {
    while (i + 1 < at.length && at[i + 1] <= pos) i++;
    if (i < 0) return pos + (end ? 1 : 0);
    const past = pos - at[i] - swaps[i].text.length;
    if (past >= 0) return swaps[i].to + past + (end ? 1 : 0);
    return end ? swaps[i].to : swaps[i].from;
  };
  return textMatches(text, query).map(({ start, end }) => {
    const from = inSource(start, false);
    return { from, to: inSource(end - 1, true) };
  });
}

/** Those of `spans` that overlap one of `others`, or none. Both in order. */
function overlapping<T extends Span>(spans: T[], others: readonly Span[], wanted: boolean): T[] {
  let i = 0;
  return spans.filter(({ from, to }) => {
    while (i < others.length && others[i].to <= from) i++;
    return (i < others.length && others[i].from < to) === wanted;
  });
}

/** `swaps` in order, less any that starts inside another. */
function inOrder(swaps: Swap[]): Swap[] {
  let end = 0;
  return swaps
    .sort((a, b) => a.from - b.from || b.to - a.to)
    .filter((s) => s.from >= end && ((end = s.to), true));
}

/** A match, and whether the reading view shows its text. */
export interface Match extends Span {
  shown: boolean;
}

/**
 * Plain, case-insensitive substring matches. First those the reading view has
 * (highlightSearchMatches), in the text as it is drawn: with each of `swaps`
 * (a character reference, a tag) and of the marks in `syntax` as what the page
 * shows for it, and no comment marker (`markers`) there at all. Then those in
 * the source of that syntax, where a link goes say, which only an editor can
 * find. With no `syntax` the source itself is what shows, and a match that
 * reaches into a marker is not one.
 */
export function findMatches(
  source: string,
  query: string,
  markers: readonly Span[],
  swaps: readonly Swap[] = [],
  syntax?: readonly Swap[],
): Match[] {
  if (!query) return [];
  if (!syntax)
    return overlapping(scan(source, query, inOrder([...swaps])), markers, false).map((m) => ({
      ...m,
      shown: true,
    }));
  const gone = markers.map(({ from, to }) => ({ from, to, text: '' }));
  const drawn = scan(source, query, inOrder([...gone, ...swaps, ...syntax]));
  const shown = drawn.map((m) => ({ ...m, shown: true }));
  const all = scan(source, query, inOrder([...swaps]));
  // By its words: the space around a cell's text is not one to find.
  const words = all.map((m) => {
    const text = source.slice(m.from, m.to);
    const from = m.from + text.length - text.trimStart().length;
    return { from, to: from + text.trim().length, m };
  });
  let rest = overlapping(words, inOrder([...syntax]), true).map((w) => w.m);
  rest = overlapping(overlapping(rest, markers, false), drawn, false);
  if (!rest.length) return shown;
  return [...shown, ...rest.map((m) => ({ ...m, shown: false }))].sort((a, b) => a.from - b.from);
}

/** Drawn as a diagram, whose labels are matched as they are drawn
 *  (searchMarks.ts). */
function isDiagram(state: EditorState, fence: SyntaxNode | null): boolean {
  const info = fence?.getChild('CodeInfo');
  return !!info && state.sliceDoc(info.from, info.to).trim() === 'mermaid';
}

/** Marks the page draws nothing for. */
const MARKS = new Set([
  'EmphasisMark',
  'StrikethroughMark',
  'CodeMark',
  'CodeInfo',
  'HeaderMark',
  'QuoteMark',
  'ListMark',
  'TaskMarker',
  'HorizontalRule',
  'HTMLTag',
]);

/** In a block of HTML: a comment, an element whose text is never drawn, and a
 *  character reference. Its tags are islandTags'. */
const IN_HTML = /<!--([\s\S]*?)-->|<(style|script)\b[\s\S]*?<\/\2\s*>|&#?\w+;/gi;

/** The syntax in the document the reading view shows no text for, or other. */
function syntaxSwaps(state: EditorState, tree: Tree): Swap[] {
  const fm = frontmatterLines(state.doc);
  const start = fm ? state.doc.line(fm.to).to : 0;
  const out: Swap[] = [];
  const swap = (from: number, to: number, text = '') => out.push({ from, to, text });
  const comments = state.facet(commentVisibility);
  tree.iterate({
    from: start,
    enter: ({ name, from, to, node }) => {
      if (from < start) return;
      const note = footnoteMark(state, node);
      if (note) {
        swap(note.from, note.to);
        return false;
      }
      if (MARKS.has(name)) swap(from, to);
      else if (name === 'Escape') swap(from, from + 1);
      else if (name === 'InlineCode') {
        // Its lines are one, with a space between, past a quote's marks.
        for (const m of state.sliceDoc(from, to).matchAll(/\n[ \t]*(?:>[ \t]?)*/g))
          swap(from + m.index, from + m.index + m[0].length, ' ');
      } else if (name === 'Entity') {
        const text = decodeEntity(state.sliceDoc(from, to));
        if (text !== null) swap(from, to, text);
      } else if (name === 'TableDelimiter') {
        // The words of two cells are not one, and have no space around them.
        const line = state.doc.lineAt(from);
        const before = line.text.slice(0, from - line.from);
        const after = line.text.slice(to - line.from);
        const room = after.length - after.trimStart().length;
        swap(line.from + before.trimEnd().length, to + room, '\n');
      } else if (name === 'CodeText' && isDiagram(state, node.parent)) swap(from, to);
      else if (name === 'HTMLBlock') {
        for (const m of state.sliceDoc(from, to).matchAll(IN_HTML)) {
          const at = from + m.index;
          const text = m[0][0] === '&' ? decodeEntity(m[0]) : '';
          if (text === null || (m[1] !== undefined && isHtmlCommentShown(m[1], comments))) continue;
          swap(at, at + m[0].length, text);
        }
      } else if (name === 'LinkMark' && node.parent?.name === 'Autolink') swap(from, to);
      else if ((name === 'Image' || name === 'Link') && !isUndefinedReference(state, node)) {
        const tail = name === 'Link' && linkTail(node);
        if (name === 'Image') swap(from, to);
        else if (tail) {
          swap(from, from + 1);
          swap(tail.from, tail.to);
        }
      }
    },
  });
  return out;
}

interface SearchState {
  matches: Match[];
  decos: DecorationSet;
  /** Those with a character in them that a widget draws. */
  around: DecorationSet;
}

/** Inclusive, so that a match which is one character reference takes in the
 *  widget drawn for it (CodeMirror opens the mark before the widget). */
const hit = { tagName: 'mark', inclusive: true, class: 'search-highlight' };
const HIT = Decoration.mark(hit);
const ACTIVE_HIT = Decoration.mark({
  ...hit,
  class: 'search-highlight search-highlight-active',
  attributes: { 'data-search-active': '' },
});

const NONE: SearchState = { matches: [], decos: Decoration.none, around: Decoration.none };

function build(state: EditorState, cfg: SearchConfig): SearchState {
  // markerRanges walks the whole document with a regex, and doc.toString()
  // copies the whole buffer; skip both entirely when search is closed (query
  // empty) so an idle document isn't rescanned on every keystroke.
  if (!cfg.query) return NONE;
  const text = state.doc.toString();
  // The comments the reading view hides, which it cannot find a match in.
  const skip = [...markerRanges(text), ...hiddenCommentRanges(state)];
  skip.sort((a, b) => a.from - b.from);
  // A tag has no text, and the text on its two sides is one: `H<sub>2</sub>O`.
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  const tags = new Map<number, Swap>();
  const inText = htmlElements(state).flatMap((e) => e.tags);
  for (const { from, to } of [...inText, ...islandTags(state, tree)])
    tags.set(from, { from, to, text: '' });
  const references = characterReferences(state);
  const swaps = [...references, ...tags.values()];
  // The raw view's editor has no language: it shows the source.
  const syntax = state.facet(language) ? syntaxSwaps(state, tree) : undefined;
  const matches = findMatches(text, cfg.query, skip, swaps, syntax);
  const active = matches[cfg.activeIndex];
  const mark = (m: Match) => (m === active ? ACTIVE_HIT : HIT).range(m.from, m.to);
  return {
    matches,
    decos: Decoration.set(overlapping(matches, references, false).map(mark), true),
    around: Decoration.set(overlapping(matches, references, true).map(mark), true),
  };
}

export const searchField = StateField.define<SearchState>({
  create: (s) => build(s, s.facet(searchConfig)),
  update(value, tr) {
    const cfgChanged =
      tr.startState.facet(searchConfig) !== tr.state.facet(searchConfig) ||
      tr.startState.facet(commentVisibility) !== tr.state.facet(commentVisibility);
    // The hidden comments are read off the parse, which can finish after the
    // text arrives.
    const parsed =
      !!tr.state.facet(searchConfig).query && syntaxTree(tr.startState) !== syntaxTree(tr.state);
    if (!tr.docChanged && !cfgChanged && !parsed) return value;
    return build(tr.state, tr.state.facet(searchConfig));
  },
  // Inside every other mark on the text, as in the reading view: a match in a
  // code chip or a comment's highlight is drawn over it. A mark there cannot
  // take in a widget, so one that has to is not.
  provide: (f) => [
    Prec.highest(EditorView.decorations.from(f, (s) => s.decos)),
    EditorView.decorations.from(f, (s) => s.around),
  ],
});

/** Opens the source of the table, diagram or HTML the active match is in, as
 *  nothing drawn there shows it. Sent with the selection put on the match. */
export const openMatch = StateEffect.define<number>();

/** The match whose block is open for it, until the search or the caret moves. */
export const openedMatch = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(openMatch)) return e.value;
    if (value === null || tr.selection) return null;
    if (tr.startState.facet(searchConfig) !== tr.state.facet(searchConfig)) return null;
    return tr.changes.mapPos(value);
  },
});

export function searchExtension(): Extension {
  return searchField;
}
