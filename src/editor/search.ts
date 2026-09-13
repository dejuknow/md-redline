import { Facet, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { markerRanges, type Span } from './comments';

export interface SearchConfig {
  query: string;
  activeIndex: number;
}

export const searchConfig = Facet.define<SearchConfig, SearchConfig>({
  combine: (v) => v[0] ?? { query: '', activeIndex: -1 },
});

/**
 * Plain, case-insensitive substring matches, the same rule as
 * highlightSearchMatches in the rendered view. Hits that begin inside a
 * comment marker are dropped so counts agree with a view that never shows
 * marker bytes.
 */
export function findMatches(text: string, query: string, markers: Span[]): Span[] {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const out: Span[] = [];
  let i = 0;
  let m = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) {
    while (m < markers.length && markers[m].to <= i) m++;
    const inMarker = m < markers.length && i >= markers[m].from && i < markers[m].to;
    if (!inMarker) out.push({ from: i, to: i + needle.length });
    i += Math.max(needle.length, 1);
  }
  return out;
}

interface SearchState {
  matches: Span[];
  decos: DecorationSet;
}

function build(text: string, cfg: SearchConfig): SearchState {
  const matches = findMatches(text, cfg.query, markerRanges(text));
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
  create: (s) => build(s.doc.toString(), s.facet(searchConfig)),
  update(value, tr) {
    const cfgChanged = tr.startState.facet(searchConfig) !== tr.state.facet(searchConfig);
    if (!tr.docChanged && !cfgChanged) return value;
    return build(tr.state.doc.toString(), tr.state.facet(searchConfig));
  },
  provide: (f) => EditorView.decorations.from(f, (s) => s.decos),
});

export function searchExtension(): Extension {
  return searchField;
}
