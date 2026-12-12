import { Facet, StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { markerRanges, type Span } from './comments';
import { commentVisibility, hiddenCommentRanges } from './hiddenComments';
import { syntaxTree } from '@codemirror/language';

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
 * with a view that never shows marker bytes.
 */
export function findMatches(text: string, query: string, markers: Span[]): Span[] {
  if (!query) return [];
  const re = new RegExp(escapeRegExp(query), 'gi');
  const out: Span[] = [];
  let m = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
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

function build(state: EditorState, cfg: SearchConfig): SearchState {
  // markerRanges walks the whole document with a regex, and doc.toString()
  // copies the whole buffer; skip both entirely when search is closed (query
  // empty) so an idle document isn't rescanned on every keystroke.
  if (!cfg.query) return { matches: [], decos: Decoration.none };
  const text = state.doc.toString();
  // Nor a match in a comment the reading view hides, which it cannot find.
  const skip = [...markerRanges(text), ...hiddenCommentRanges(state)];
  skip.sort((a, b) => a.from - b.from);
  const matches = findMatches(text, cfg.query, skip);
  const decos = Decoration.set(
    matches.map((s, i) =>
      Decoration.mark(
        i === cfg.activeIndex
          ? {
              tagName: 'mark',
              class: 'search-highlight search-highlight-active',
              attributes: { 'data-search-active': '' },
            }
          : { tagName: 'mark', class: 'search-highlight' },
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
