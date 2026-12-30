import { Facet, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
  gutters,
  WidgetType,
} from '@codemirror/view';
import { markerSummary, rawRegions } from '../components/RawView';
import { activeCommentFacet, markerRanges } from './comments';

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * The user-expanded marker ids (folded is the default). The host feeds it
 * the fold state it shares with the read-only raw view, through a
 * compartment, so a marker unfolded there stays unfolded here.
 */
export const expandedMarkersFacet = Facet.define<ReadonlySet<string>, ReadonlySet<string>>({
  combine: (v) => v[0] ?? NO_IDS,
});

/** Called with a marker's id when its pill is pressed. */
export const markerToggle = Facet.define<(id: string) => void, ((id: string) => void) | null>({
  combine: (v) => v[0] ?? null,
});

interface MarkerInfo {
  from: number;
  to: number;
  id: string | null;
  summary: string | null;
}

/**
 * One line's piece of a comment marker, drawn the way RawView draws it (see
 * buildHighlightedHtml and splitHighlightedHtml): the first piece is the
 * marker span with the folded pill and the JSON; a later piece of a marker
 * that runs over several lines is the same marker span reopened with only
 * that line's slice of the JSON. A marker with no readable id is its text in
 * a plain marker span, with no pill.
 */
class MarkerSegment extends WidgetType {
  readonly text: string;
  readonly id: string | null;
  readonly summary: string | null;
  readonly first: boolean;
  readonly folded: boolean;
  readonly active: boolean;

  constructor(
    text: string,
    id: string | null,
    summary: string | null,
    first: boolean,
    folded: boolean,
    active: boolean,
  ) {
    super();
    this.text = text;
    this.id = id;
    this.summary = summary;
    this.first = first;
    this.folded = folded;
    this.active = active;
  }

  eq(other: MarkerSegment): boolean {
    return (
      other.text === this.text &&
      other.id === this.id &&
      other.summary === this.summary &&
      other.first === this.first &&
      other.folded === this.folded &&
      other.active === this.active
    );
  }

  toDOM(): HTMLElement {
    const outer = document.createElement('span');
    outer.className = 'raw-comment-marker';
    if (this.id === null || this.summary === null) {
      outer.textContent = this.text;
      return outer;
    }
    if (this.folded) outer.classList.add('raw-marker-folded');
    if (this.active) outer.classList.add('raw-comment-marker-active');
    outer.setAttribute('data-comment-id', this.id);
    if (this.first) {
      const pill = document.createElement('span');
      pill.className = 'raw-marker-pill';
      pill.textContent = this.summary;
      outer.appendChild(pill);
    }
    const json = document.createElement('span');
    json.className = 'raw-marker-json';
    json.textContent = this.text;
    outer.appendChild(json);
    return outer;
  }

  // A press reaches the editor's handlers (the fold toggle below); every
  // other event in the pill is the pill's own.
  ignoreEvent(event: Event): boolean {
    return event.type !== 'mousedown';
  }
}

interface RawLayer {
  /** The syntax colouring, every non-marker region of rawRegions. */
  marks: Range<Decoration>[];
  markers: MarkerInfo[];
  decos: DecorationSet;
  /** Each marker's whole span, lines included, for atomicRanges. */
  atomic: DecorationSet;
}

function scan(state: EditorState): Pick<RawLayer, 'marks' | 'markers' | 'atomic'> {
  const text = state.doc.toString();
  const marks: Range<Decoration>[] = [];
  for (const r of rawRegions(text)) {
    // Markers come from markerRanges below, drawn as widgets.
    if (r.className === 'raw-comment-marker' || r.end <= r.start) continue;
    marks.push(Decoration.mark({ class: r.className }).range(r.start, r.end));
  }
  const markers = markerRanges(text).map((m) => {
    const info = markerSummary(text.slice(m.from, m.to));
    return { from: m.from, to: m.to, id: info?.id ?? null, summary: info?.summary ?? null };
  });
  const atomic = Decoration.set(markers.map((m) => Decoration.replace({}).range(m.from, m.to)));
  return { marks, markers, atomic };
}

function draw(
  state: EditorState,
  marks: Range<Decoration>[],
  markers: MarkerInfo[],
): DecorationSet {
  const expanded = state.facet(expandedMarkersFacet);
  const activeId = state.facet(activeCommentFacet);
  // RawView rings only the first marker with the active id.
  let ringed = false;
  const ranges = [...marks];
  for (const m of markers) {
    const folded = m.id !== null && !expanded.has(m.id);
    const active = !ringed && m.id !== null && m.id === activeId;
    if (active) ringed = true;
    // One replace per line, so a marker over several lines keeps every line
    // (and its number) that RawView draws. An empty line inside the JSON has
    // nothing to draw and gets no piece (an empty replace is not a valid
    // range); the atomic span still covers it.
    for (let pos = m.from, first = true; ; ) {
      const line = state.doc.lineAt(pos);
      const end = Math.min(m.to, line.to);
      if (end > pos) {
        const widget = new MarkerSegment(
          state.doc.sliceString(pos, end),
          m.id,
          m.summary,
          first,
          folded,
          active && first,
        );
        ranges.push(Decoration.replace({ widget }).range(pos, end));
        first = false;
      }
      if (end >= m.to) break;
      pos = line.to + 1;
    }
  }
  return Decoration.set(ranges, true);
}

function build(state: EditorState): RawLayer {
  const { marks, markers, atomic } = scan(state);
  return { marks, markers, atomic, decos: draw(state, marks, markers) };
}

const rawLayerField = StateField.define<RawLayer>({
  create: build,
  update(value, tr) {
    if (tr.docChanged) return build(tr.state);
    const facetsChanged =
      tr.startState.facet(expandedMarkersFacet) !== tr.state.facet(expandedMarkersFacet) ||
      tr.startState.facet(activeCommentFacet) !== tr.state.facet(activeCommentFacet);
    if (!facetsChanged) return value;
    return { ...value, decos: draw(tr.state, value.marks, value.markers) };
  },
  provide: (f) => [
    EditorView.decorations.from(f, (l) => l.decos),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
  ],
});

/** A press on a marker with an id folds or unfolds it; the caret stays. */
const pillPress = EditorView.domEventHandlers({
  mousedown: (event, view) => {
    const target = event.target as HTMLElement | null;
    const el = target?.closest?.<HTMLElement>('.raw-comment-marker[data-comment-id]');
    const id = el?.getAttribute('data-comment-id');
    if (!el || !id || !view.contentDOM.contains(el)) return false;
    event.preventDefault();
    view.state.facet(markerToggle)?.(id);
    return true;
  },
});

/**
 * The raw view's look for a plain source editor: RawView's syntax colouring
 * as marks with the same `raw-*` classes, and comment markers drawn as its
 * folded pills, atomic so the caret steps over them whole (the comment
 * guards keep their bytes from being edited).
 */
export function rawSourceDecorations(): Extension {
  return [rawLayerField, pillPress];
}

class RawLineNumber extends GutterMarker {
  readonly n: number;

  constructor(n: number) {
    super();
    this.n = n;
  }

  eq(other: RawLineNumber): boolean {
    return other.n === this.n;
  }

  toDOM(): Node {
    const span = document.createElement('span');
    span.className = 'raw-line-number';
    span.textContent = String(this.n);
    return span;
  }
}

/**
 * RawView's line numbers: each row's number is a `span.raw-line-number`, so
 * its width, padding, alignment and rule come from RawView's own CSS (a
 * one-row box, not a border down a wrapped line's whole height).
 *
 * Not held in place for a sideways scroll, which the raw view never has: that
 * stacks the numbers above the caret, which Chromium draws on a layer of its
 * own, and text above that loses its LCD anti-aliasing (#368). `.cm-gutters` in
 * index.css drops its z-index for the same reason.
 */
export function rawLineNumbers(): Extension {
  return [
    gutters({ fixed: false }),
    gutter({
      class: 'raw-source-gutter',
      lineMarker: (view, line) => new RawLineNumber(view.state.doc.lineAt(line.from).number),
      lineMarkerChange: (update) => update.docChanged,
      initialSpacer: (view) => new RawLineNumber(view.state.doc.lines),
    }),
  ];
}
