import { syntaxTree } from '@codemirror/language';
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

/**
 * Keeps a comment highlight off the space its words wrap at.
 *
 * The editor's text is pre-wrap and editable, so the space a line wraps at
 * stays on the line, hanging past the last word, and a highlight over it
 * paints its fill and underline into that space. The reading view drops the
 * space, so the same highlight stops at the word. CSS cannot drop it here:
 * WebKit keeps it while the line is `line-break: after-white-space` (what
 * editable text gets), and Chromium keeps any space in editable text.
 *
 * So the wrap is measured instead: every whitespace run inside a painted
 * anchor whose next character starts a lower visual line gets an outer mark,
 * `cm-anchor-wrap-gap`, which splits the anchor there; the stylesheet leaves
 * the anchor unpainted inside it and squares the corners beside it, as the
 * reading view's highlight runs on across a wrap. The marks only change
 * paint, never width, so measuring again finds the same wraps.
 *
 * The split costs the reading view's hover, where the one mark lights on
 * every line: here only the piece under the pointer would. A stylesheet of
 * the plugin's own lights every piece of the hovered comments on that line
 * instead (CodeMirror redraws any attribute it did not set on its marks).
 */

const setGaps = StateEffect.define<readonly number[]>();

const gapMark = Decoration.mark({ class: 'cm-anchor-wrap-gap' });

/** Each gap is a whitespace run's [from, to), flattened: f0, t0, f1, t1... */
const gapField = StateField.define<{ spans: readonly number[]; decos: DecorationSet }>({
  create: () => ({ spans: [], decos: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setGaps)) {
        const ranges = [];
        for (let i = 0; i < e.value.length; i += 2)
          ranges.push(gapMark.range(e.value[i], e.value[i + 1]));
        return { spans: e.value, decos: Decoration.set(ranges) };
      }
    }
    // An edit moves the text and the plugin measures again after it; a gap
    // the edit touched goes now, or what was typed there draws unpainted.
    if (tr.docChanged) {
      const ranges = [];
      const spans: number[] = [];
      for (let i = 0; i < value.spans.length; i += 2) {
        if (tr.changes.touchesRange(value.spans[i], value.spans[i + 1])) continue;
        const from = tr.changes.mapPos(value.spans[i], 1);
        const to = tr.changes.mapPos(value.spans[i + 1], -1);
        if (to <= from) continue;
        spans.push(from, to);
        ranges.push(gapMark.range(from, to));
      }
      return { spans, decos: Decoration.set(ranges) };
    }
    return value;
  },
  provide: (f) => EditorView.outerDecorations.from(f, (v) => v.decos),
});

const WHITESPACE = /[ \t]+/g;

/** Inline code has padding, which a split would add at the gap and so move
 *  the wrap; a run inside it is left (rare inside an anchor). */
function inInlineCode(state: EditorState, pos: number): boolean {
  for (
    let n: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, 1);
    n;
    n = n.parent
  )
    if (n.name === 'InlineCode') return true;
  return false;
}

function measureGaps(view: EditorView, anchors: () => DecorationSet): number[] {
  const out: number[] = [];
  const doc = view.state.doc;
  const seen = new Set<number>();
  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    anchors().between(vFrom, vTo, (from, to) => {
      const start = Math.max(from, vFrom);
      const end = Math.min(to, vTo);
      let line = doc.lineAt(start);
      while (line.from <= end) {
        const a = Math.max(start, line.from);
        const b = Math.min(end, line.to);
        WHITESPACE.lastIndex = 0;
        const text = doc.sliceString(a, b);
        for (let m = WHITESPACE.exec(text); m; m = WHITESPACE.exec(text)) {
          const s = a + m.index;
          const e = s + m[0].length;
          // A run at either end of the line has no word on one side to wrap
          // between; a run already found under an overlapping anchor is done.
          if (s <= line.from || e >= line.to || seen.has(s)) continue;
          const before = view.coordsAtPos(s, -1);
          const after = view.coordsAtPos(e, 1);
          if (!before || !after) continue;
          if (after.top >= before.bottom - 1 && !inInlineCode(view.state, s)) {
            seen.add(s);
            out.push(s, e);
          }
        }
        if (line.to >= end || line.number === doc.lines) break;
        line = doc.line(line.number + 1);
      }
    });
  }
  // Pairs in document order, as Decoration.set wants them.
  const pairs: [number, number][] = [];
  for (let i = 0; i < out.length; i += 2) pairs.push([out[i], out[i + 1]]);
  pairs.sort((x, y) => x[0] - y[0]);
  return pairs.flat();
}

/** The reading view's hover, for every piece of `ids` on the hovered line. */
function hoverRules(ids: readonly string[]): string {
  return ids
    .map((id) => {
      const piece = `.mdr-live-editor .cm-line:has(mark:hover) mark[data-comment-ids="${CSS.escape(id)}"]`;
      return (
        `${piece}.comment-highlight { --mark-fill: var(--theme-comment-bg-hover); background-color: var(--theme-comment-bg-hover); }\n` +
        `${piece}.comment-highlight-resolved { text-decoration-thickness: 2px; }`
      );
    })
    .join('\n');
}

function sameSpans(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * `anchors` reads the painted anchor marks from the state, so a change to
 * them (a new comment, an active one) measures again.
 */
export function anchorWrapGaps(anchors: (view: EditorView) => DecorationSet): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      private lastAnchors: DecorationSet | null = null;
      private pending = false;
      private latest: readonly number[] = [];
      private hovered = '';
      readonly hoverSheet = document.createElement('style');
      constructor(view: EditorView) {
        document.head.appendChild(this.hoverSheet);
        this.schedule(view);
      }
      destroy() {
        this.hoverSheet.remove();
      }
      hover(target: EventTarget | null) {
        const ids: string[] = [];
        let el = target instanceof Element ? target.closest('mark[data-comment-ids]') : null;
        for (; el; el = el.parentElement?.closest('mark[data-comment-ids]') ?? null)
          ids.push(el.getAttribute('data-comment-ids')!);
        const key = ids.join('\n');
        if (key === this.hovered) return;
        this.hovered = key;
        this.hoverSheet.textContent = hoverRules(ids);
      }
      update(u: ViewUpdate) {
        const changedAnchors = anchors(u.view) !== this.lastAnchors;
        if (u.docChanged || u.viewportChanged || u.geometryChanged || changedAnchors)
          this.schedule(u.view);
      }
      schedule(view: EditorView) {
        this.lastAnchors = anchors(view);
        view.requestMeasure({
          key: this,
          read: (v) => measureGaps(v, () => anchors(v)),
          write: (spans, v) => {
            this.latest = spans;
            if (this.pending || sameSpans(spans, v.state.field(gapField).spans)) return;
            // Decorations change only through a transaction, and none can
            // start inside the measure cycle; the microtask still runs
            // before the frame paints, with the cycle's last measure.
            this.pending = true;
            const measuredOn = v.state.doc;
            queueMicrotask(() => {
              this.pending = false;
              // A document edited since the read has scheduled a fresh
              // measure of its own (update above).
              if (!v.dom.isConnected || v.state.doc !== measuredOn) return;
              if (!sameSpans(this.latest, v.state.field(gapField).spans))
                v.dispatch({ effects: setGaps.of(this.latest) });
            });
          },
        });
      }
    },
    {
      eventHandlers: {
        mouseover(e) {
          this.hover(e.target);
        },
        mouseleave() {
          this.hover(null);
        },
      },
    },
  );
  return [gapField, plugin];
}
