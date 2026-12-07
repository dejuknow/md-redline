import { type EditorState, Facet, type Extension, type Range, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { blockWidgetsField } from './blockWidgets';
import type { DiffLine } from '../lib/diff';
import { renderMarkdown } from '../markdown/pipeline';

/**
 * The diff overlay while editing. The reading view redraws the document as
 * removed and added blocks; the editor cannot, since its lines are the text
 * being typed into, so the change set is drawn on the lines instead:
 *
 * - a line that is new since the reference carries `cm-diff-added` (a bar
 *   and tint in the added colour);
 * - a line that replaced one (a removed line paired with the added line in
 *   its place) carries `cm-diff-modified`, with the old text as its title,
 *   so typing on a line only ever marks it and never moves it;
 * - removed lines with nothing in their place are drawn as a read-only
 *   block widget, rendered like the reading view's removed segment, where
 *   they were, or right after a collapsed table/Mermaid/image widget when
 *   that position would otherwise land inside it.
 *
 * Chunks are numbered as `useDiffLines` counts them (one contiguous run of
 * changed lines is one chunk), so the toolbar's count and the prev/next
 * controls agree with the reading view.
 */
export interface DiffOverlayConfig {
  lines: DiffLine[];
  /** 1-indexed clean line number to 0-indexed raw line (`useDiffLines`). */
  newCleanToRawLine: number[];
  filePath?: string;
  keepLineBreaks?: boolean;
}

export const diffConfig = Facet.define<DiffOverlayConfig | null, DiffOverlayConfig | null>({
  combine: (values) => values[0] ?? null,
});

class RemovedWidget extends WidgetType {
  readonly text: string;
  readonly chunk: number;
  readonly filePath: string | undefined;
  readonly keepLineBreaks: boolean | undefined;
  constructor(
    text: string,
    chunk: number,
    filePath: string | undefined,
    keepLineBreaks: boolean | undefined,
  ) {
    super();
    this.text = text;
    this.chunk = chunk;
    this.filePath = filePath;
    this.keepLineBreaks = keepLineBreaks;
  }
  toDOM() {
    const d = document.createElement('div');
    d.className = 'cm-diff-removed rendered-diff-removed';
    d.dataset.chunkIndex = String(this.chunk);
    d.dataset.diffPart = 'removed';
    d.contentEditable = 'false';
    d.innerHTML = renderMarkdown(this.text, this.filePath, {
      allowFrontmatter: false,
      keepLineBreaks: this.keepLineBreaks,
    });
    return d;
  }
  eq(other: RemovedWidget) {
    return (
      other.text === this.text &&
      other.chunk === this.chunk &&
      other.filePath === this.filePath &&
      other.keepLineBreaks === this.keepLineBreaks
    );
  }
  ignoreEvent() {
    return true;
  }
}

interface Row {
  /** Document position the row is drawn at. */
  pos: number;
  chunk: number;
  deco: Decoration;
  /** A rewritten line is drawn once, as `modified`. */
  part: 'added' | 'modified' | 'removed';
  /** The row's text, for the scroll strip's label. */
  text: string;
}

/** Whether a block widget is the overlay's removed block for `chunk`. */
export function isRemovedBlock(widget: unknown, chunk: number): boolean {
  return widget instanceof RemovedWidget && widget.chunk === chunk;
}

/** Position of a 0-indexed raw line's start, clamped to the document. */
function rawLineStart(state: EditorState, raw: number): number {
  const n = Math.min(Math.max(raw + 1, 1), state.doc.lines);
  return state.doc.line(n).from;
}

/**
 * The end of the collapsed table/Mermaid/image block that strictly contains
 * `pos`, or null when `pos` is not inside one. blockWidgetsField only exists
 * in state when blockWidgets() is installed, so a state built without it (as
 * some tests do) simply reports no collapsed blocks.
 */
function collapsedBlockEnd(state: EditorState, pos: number): number | null {
  const blocks = state.field(blockWidgetsField, false);
  if (!blocks) return null;
  let end: number | null = null;
  blocks.between(pos, pos, (from, to) => {
    if (from < pos && pos < to) end = to;
  });
  return end;
}

/**
 * One row per changed line, plus one widget per run of removed lines left
 * without replacements. Exported for the unit tests.
 */
export function diffRows(state: EditorState, cfg: DiffOverlayConfig): Row[] {
  const rows: Row[] = [];
  const { lines, newCleanToRawLine } = cfg;
  const rawOf = (line: DiffLine): number | null =>
    line.newLineNo != null ? (newCleanToRawLine[line.newLineNo - 1] ?? null) : null;
  let chunk = -1;
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === 'same') {
      i += 1;
      continue;
    }
    chunk += 1;
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    let j = i;
    while (j < lines.length && lines[j].type !== 'same') {
      (lines[j].type === 'removed' ? removed : added).push(lines[j]);
      j += 1;
    }
    const paired = Math.min(removed.length, added.length);
    added.forEach((line, k) => {
      const raw = rawOf(line);
      if (raw == null) return;
      const modified = k < paired;
      rows.push({
        pos: rawLineStart(state, raw),
        chunk,
        part: modified ? 'modified' : 'added',
        text: line.text,
        deco: Decoration.line({
          class: modified ? 'cm-diff-modified' : 'cm-diff-added',
          attributes: {
            'data-chunk-index': String(chunk),
            // For the scroll strip's marks (useDiffMarks).
            'data-diff-part': modified ? 'modified' : 'added',
            ...(modified ? { title: `Was: ${removed[k].text}` } : {}),
          },
        }),
      });
    });
    const leftover = removed.slice(paired);
    if (leftover.length > 0) {
      // Drawn before the first unchanged line after the run, or at the end.
      const next = j < lines.length ? rawOf(lines[j]) : null;
      let pos = next == null ? state.doc.length : rawLineStart(state, next);
      let side = next == null ? 1 : -1;
      // A collapsed table/Mermaid/image widget never lets another block
      // replacement nest inside it, so a position that would land strictly
      // inside one is redrawn right after the block instead of being lost.
      const blockEnd = collapsedBlockEnd(state, pos);
      if (blockEnd != null) {
        pos = blockEnd;
        side = 1;
      }
      const widget = new RemovedWidget(
        leftover.map((l) => l.text).join('\n'),
        chunk,
        cfg.filePath,
        cfg.keepLineBreaks,
      );
      rows.push({
        pos,
        chunk,
        part: 'removed',
        text: leftover.map((l) => l.text).join('\n'),
        deco: Decoration.widget({ widget, block: true, side }),
      });
    }
    i = j;
  }
  return rows;
}

function build(state: EditorState): DecorationSet {
  const cfg = state.facet(diffConfig);
  if (!cfg) return Decoration.none;
  const ranges: Range<Decoration>[] = diffRows(state, cfg).map((r) => r.deco.range(r.pos));
  return Decoration.set(ranges, true);
}

const diffField = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    if (tr.state.facet(diffConfig) !== tr.startState.facet(diffConfig)) return build(tr.state);
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** The first drawn position of every chunk, in chunk order. */
/** The overlay's rows for the current diff; none while it is off. */
export function overlayRows(state: EditorState): Row[] {
  const cfg = state.facet(diffConfig);
  return cfg ? diffRows(state, cfg) : [];
}

export function diffChunkPositions(state: EditorState): number[] {
  const cfg = state.facet(diffConfig);
  if (!cfg) return [];
  const firsts: number[] = [];
  for (const r of diffRows(state, cfg)) {
    if (firsts[r.chunk] == null || r.pos < firsts[r.chunk]) firsts[r.chunk] = r.pos;
  }
  return firsts;
}

export function diffOverlay(): Extension {
  return [diffField];
}
