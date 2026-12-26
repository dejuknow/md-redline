import { Facet, StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { markerRanges, type Span } from './comments';
import { commentVisibility, hiddenCommentRanges } from './hiddenComments';
import { islandTags } from './htmlIslands';
import { characterReferences, htmlElements } from './inlineText';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';

export interface SearchConfig {
  query: string;
  activeIndex: number;
}

export const searchConfig = Facet.define<SearchConfig, SearchConfig>({
  combine: (v) => v[0] ?? { query: '', activeIndex: -1 },
});

/** Escapes every regex metacharacter so `s` matches only itself literally. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Plain, case-insensitive substring matches, the same rule as
 * highlightSearchMatches in the rendered view. Matching scans the original
 * text with a case-insensitive regex instead of indexOf on a lowercased
 * copy, so a casefold-expanding character (such as the Turkish U+0130)
 * before a match never shifts the reported offsets. A match that overlaps a
 * comment marker at all, not just at its start, is dropped so counts agree
 * with a view that never shows marker bytes. `entities` are the character
 * references and the hidden tags: each is matched as the text it is drawn as
 * (none for a tag), and a match that takes one in covers its whole source.
 */
export function findMatches(
  source: string,
  query: string,
  markers: Span[],
  entities: ReadonlyArray<Span & { text: string }> = [],
): Span[] {
  if (!query) return [];
  let text = '';
  let read = 0;
  // Where each character reference landed in `text`.
  const at = entities.map((e) => {
    text += source.slice(read, e.from);
    const from = text.length;
    text += e.text;
    read = e.to;
    return from;
  });
  text += source.slice(read);
  // The reference `pos` is in or past; matches come in order, so it only
  // moves forward.
  let e = -1;
  const inSource = (pos: number, end: boolean) => {
    while (e + 1 < at.length && at[e + 1] <= pos) e++;
    if (e < 0) return pos + (end ? 1 : 0);
    const past = pos - at[e] - entities[e].text.length;
    if (past >= 0) return entities[e].to + past + (end ? 1 : 0);
    return end ? entities[e].to : entities[e].from;
  };
  const re = new RegExp(escapeRegExp(query), 'gi');
  const out: Span[] = [];
  let m = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const from = inSource(match.index, false);
    const to = inSource(match.index + match[0].length - 1, true);
    while (m < markers.length && markers[m].to <= from) m++;
    const overlapsMarker = m < markers.length && to > markers[m].from && from < markers[m].to;
    if (!overlapsMarker) out.push({ from, to });
  }
  return out;
}

interface SearchState {
  matches: Span[];
  decos: DecorationSet;
}

/** Inclusive, so that a match which is one character reference takes in the
 *  widget drawn for it (CodeMirror opens the mark before the widget). */
const HIT = { tagName: 'mark', inclusive: true };

function build(state: EditorState, cfg: SearchConfig): SearchState {
  // markerRanges walks the whole document with a regex, and doc.toString()
  // copies the whole buffer; skip both entirely when search is closed (query
  // empty) so an idle document isn't rescanned on every keystroke.
  if (!cfg.query) return { matches: [], decos: Decoration.none };
  const text = state.doc.toString();
  // Nor a match in a comment the reading view hides, which it cannot find.
  const skip = [...markerRanges(text), ...hiddenCommentRanges(state)];
  skip.sort((a, b) => a.from - b.from);
  // A tag has no text, and the text on its two sides is one: `H<sub>2</sub>O`.
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  const tags = new Map<number, Span & { text: string }>();
  const inText = htmlElements(state).flatMap((e) => e.tags);
  for (const { from, to } of [...inText, ...islandTags(state, tree)])
    tags.set(from, { from, to, text: '' });
  const swaps = [...characterReferences(state), ...tags.values()].sort((a, b) => a.from - b.from);
  const matches = findMatches(text, cfg.query, skip, swaps);
  const decos = Decoration.set(
    matches.map((s, i) =>
      Decoration.mark(
        i === cfg.activeIndex
          ? {
              ...HIT,
              class: 'search-highlight search-highlight-active',
              attributes: { 'data-search-active': '' },
            }
          : { ...HIT, class: 'search-highlight' },
      ).range(s.from, s.to),
    ),
    true,
  );
  return { matches, decos };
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
  provide: (f) => EditorView.decorations.from(f, (s) => s.decos),
});

export function searchExtension(): Extension {
  return searchField;
}
