import { useEffect, useRef, useState } from 'react';

export type DiffMarkPartType = 'removed' | 'added';

export interface DiffMarkPart {
  type: DiffMarkPartType;
  /** The part's height in scroll-content pixels, its share of the mark. */
  height: number;
}

export interface DiffMark {
  /** The change's chunk index, what the diff bar's prev/next steps through. */
  index: number;
  /** Where the change starts, as a fraction of the scroll content's height. */
  y01: number;
  /** How much of the content it covers, the same way. */
  h01: number;
  /** Its removed and added halves, top to bottom, as the blocks stack. */
  parts: DiffMarkPart[];
  label: string;
}

const LABEL_CHARS = 60;
/**
 * What each diff view marks as changed: RenderedDiffView's block wrappers and
 * RawView's changed rows, each with its change's chunk index.
 */
const CHANGE_PARTS = '[data-diff-part][data-chunk-index]';
/** Where each view's diff lays out, watched for reflow. */
const DIFF_CONTENT = '[data-prose-column], .raw-view-table';

export type DiffMarksMode = 'rendered' | 'raw' | null;

function excerpt(el: Element): string {
  // A raw row's line number is not part of its text, and neither is a comment
  // marker: its pill and its hidden JSON are both in the cell's textContent.
  const cell = el.querySelector('.raw-line-content');
  let content: Element = el;
  if (cell) {
    content = cell.cloneNode(true) as Element;
    for (const marker of content.querySelectorAll('.raw-comment-marker')) marker.remove();
  }
  const text = (content.textContent ?? '').replace(/\s+/g, ' ').trim();
  // By code point, so an emoji at the cut is never split in half.
  const chars = Array.from(text);
  return chars.length > LABEL_CHARS ? `${chars.slice(0, LABEL_CHARS).join('')}…` : text;
}

/**
 * One pass over a diff view's changed blocks or rows (`[data-diff-part]`): one
 * mark per change, spanning its removed and added parts, in scroll-content
 * fractions. A removed block and the added one after it share an index, so a
 * rewrite is one mark with two parts. Raw rows of one kind in a row fold into
 * one part.
 */
export function measureDiffMarks(container: HTMLElement): DiffMark[] {
  const containerRect = container.getBoundingClientRect();
  const scrollHeight = container.scrollHeight || 1;
  const byIndex = new Map<
    number,
    { top: number; bottom: number; parts: DiffMarkPart[]; removed?: string; added?: string }
  >();
  for (const el of container.querySelectorAll<HTMLElement>(CHANGE_PARTS)) {
    const index = Number(el.dataset.chunkIndex);
    const part = el.dataset.diffPart;
    if (!Number.isFinite(index) || (part !== 'removed' && part !== 'added')) continue;
    const type: DiffMarkPartType = part;
    const rect = el.getBoundingClientRect();
    const top = rect.top - containerRect.top + container.scrollTop;
    const entry = byIndex.get(index) ?? { top, bottom: top, parts: [] };
    entry.top = Math.min(entry.top, top);
    entry.bottom = Math.max(entry.bottom, top + rect.height);
    const last = entry.parts[entry.parts.length - 1];
    if (last?.type === type) last.height += rect.height;
    else entry.parts.push({ type, height: rect.height });
    // The first part of its kind with any text: raw changes often open on a
    // blank line.
    if (!entry[type]) {
      const text = excerpt(el);
      if (text) entry[type] = text;
    }
    byIndex.set(index, entry);
  }
  const clamp = (n: number) => Math.min(Math.max(n, 0), 1);
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, e]) => {
      const kinds = new Set(e.parts.map((p) => p.type));
      const verb = kinds.size > 1 ? 'Changed' : kinds.has('removed') ? 'Removed' : 'Added';
      const text = e.added || e.removed || '';
      return {
        index,
        y01: clamp(e.top / scrollHeight),
        h01: clamp((e.bottom - e.top) / scrollHeight),
        parts: e.parts,
        label: text ? `${verb}: ${text}` : verb,
      };
    });
}

function sameMarks(a: DiffMark[], b: DiffMark[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (m, i) =>
        m.index === b[i].index &&
        m.y01 === b[i].y01 &&
        m.h01 === b[i].h01 &&
        m.label === b[i].label &&
        m.parts.length === b[i].parts.length &&
        m.parts.every((p, j) => p.type === b[i].parts[j].type && p.height === b[i].parts[j].height),
    )
  );
}

/**
 * Geometry for the diff's overview ruler: where each change sits in the
 * diff the view shows. Re-measures when the diff or the view changes and when
 * the document's height does (images, diagrams, folded markers, a resized
 * window).
 */
export function useDiffMarks(
  containerRef: React.RefObject<HTMLElement | null>,
  /** The view showing the diff, or null when no diff shows. */
  mode: DiffMarksMode,
  /** Changes whenever the diff's content does, so a new diff is measured. */
  diffSignal: unknown,
): DiffMark[] {
  const [marks, setMarks] = useState<DiffMark[]>([]);
  const lastSizeRef = useRef<string | null>(null);
  const [remeasureTick, setRemeasureTick] = useState(0);

  useEffect(() => {
    if (!mode) {
      setMarks((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const next = measureDiffMarks(container);
    setMarks((prev) => (sameMarks(prev, next) ? prev : next));
  }, [containerRef, mode, diffSignal, remeasureTick]);

  useEffect(() => {
    if (!mode) return;
    const container = containerRef.current;
    // The content, not the sheet: the sheet's min-height pins it to the
    // window in a short document, so an image loading above a change would
    // move the change without changing the sheet's height.
    const prose = container?.querySelector<HTMLElement>(DIFF_CONTENT);
    if (!container || !prose) return;
    // The last size is kept across a re-attach, so a diff update the measure
    // effect already handled is not measured again when the observer's first
    // report finds nothing changed.
    const ro = new ResizeObserver(() => {
      const size = `${prose.offsetHeight}:${container.clientHeight}`;
      if (lastSizeRef.current !== size) {
        lastSizeRef.current = size;
        setRemeasureTick((t) => t + 1);
      }
    });
    ro.observe(prose);
    // The container too: a narrower window rewraps the prose, but a taller
    // or shorter window changes the fractions without touching the prose.
    ro.observe(container);
    return () => ro.disconnect();
  }, [containerRef, mode, diffSignal]);

  return marks;
}
