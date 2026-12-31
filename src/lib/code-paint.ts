import { CODE_KINDS, type CodeKind, type CodeToken } from './code-tokens';
import { highlightRegistry } from './highlight-registry';

/**
 * Colours code without touching the page (#40): each word is a range registered
 * under its kind, which `::highlight(code-…)` in index.css gives its ink. A span
 * around each would end the text run it is in, which moves the letters beside it,
 * and would be one more thing for the comments' and the search's marks to split.
 *
 * Browsers look at every range each time they draw a line, or the page changes,
 * so only code on or near the screen is given any: a long document's worth took
 * WebKit a second to draw. A browser without the API shows code plain.
 */
type Painted = Record<CodeKind, StaticRange[]>;

/** Each view's ranges. */
const painted = new Map<Element, Painted>();
const drawn = new Set<CodeKind>();

export const canPaintCode = () =>
  highlightRegistry() !== null && typeof StaticRange !== 'undefined';

export const noRanges = (): Painted => ({
  keyword: [],
  string: [],
  number: [],
  type: [],
  comment: [],
});

function publish(): void {
  const registry = highlightRegistry();
  if (!registry) return;
  for (const kind of CODE_KINDS) {
    const ranges = [...painted.values()].flatMap((p) => p[kind]);
    const name = `code-${kind}`;
    if (ranges.length > 0) {
      const highlight = new registry.Highlight();
      // One by one: a call can only take so many.
      for (const range of ranges) highlight.add(range);
      registry.highlights.set(name, highlight);
      drawn.add(kind);
    } else if (drawn.delete(kind)) registry.highlights.delete(name);
  }
}

/** Colour these words in `owner`, in place of the ones it had. */
export function paintCode(owner: Element, ranges: Painted): void {
  if (CODE_KINDS.every((kind) => ranges[kind].length === 0)) {
    if (!painted.delete(owner)) return;
  } else painted.set(owner, ranges);
  publish();
}

export function clearCode(owner: Element): void {
  if (painted.delete(owner)) publish();
}

/**
 * Adds the part of each token that is in `node`, whose text starts at `start`.
 * None in a mark, a comment's or the search's: a highlight's ink reaches the
 * mark's underline as well, and the quiet ones are too faint on a dark theme's fill.
 */
export function addRanges(
  into: Painted,
  node: Text,
  start: number,
  tokens: readonly CodeToken[],
): void {
  if (node.parentElement?.closest('mark')) return;
  const end = start + node.data.length;
  // The first that ends in it.
  let low = 0;
  for (let high = tokens.length; low < high; ) {
    const mid = (low + high) >> 1;
    if (tokens[mid].to > start) high = mid;
    else low = mid + 1;
  }
  for (let i = low; i < tokens.length && tokens[i].from < end; i++) {
    const { from, to, kind } = tokens[i];
    into[kind].push(
      new StaticRange({
        startContainer: node,
        startOffset: Math.max(from, start) - start,
        endContainer: node,
        endOffset: Math.min(to, end) - start,
      }),
    );
  }
}
