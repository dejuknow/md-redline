import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { uniqueSlugs } from '../lib/heading-slugs';
import type { TocHeading } from '../components/MarkdownViewer';

export interface EditorHeading extends TocHeading {
  /** Document offset of the heading's first character. */
  pos: number;
}

const HEADING = /^(?:ATXHeading|SetextHeading)(\d)$/;
// Nodes whose source text is syntax, not heading text. An HTML comment,
// review comment markers among them, never shows in the rendered heading.
const MARKS = new Set([
  'HeaderMark',
  'Comment',
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'LinkMark',
  'URL',
]);

function headingText(
  state: EditorState,
  node: { from: number; to: number; node: import('@lezer/common').SyntaxNode },
): string {
  let out = '';
  let cursor = node.from;
  node.node.cursor().iterate((n) => {
    if (n.from === node.from && n.to === node.to) return true;
    if (MARKS.has(n.name)) {
      out += state.sliceDoc(cursor, n.from);
      cursor = n.to;
      return false;
    }
    return true;
  });
  out += state.sliceDoc(cursor, node.to);
  // A setext heading's underline is the second line; drop it.
  return out.split('\n')[0].trim();
}

/** Headings in document order with the same ids the other views produce. */
export function extractHeadings(state: EditorState): EditorHeading[] {
  const found: Array<{ text: string; level: number; pos: number }> = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      const m = HEADING.exec(n.name);
      if (!m) return true;
      found.push({ text: headingText(state, n), level: Number(m[1]), pos: n.from });
      return false;
    },
  });
  const ids = uniqueSlugs(found.map((h) => h.text));
  return found.map((h, i) => ({ ...h, id: ids[i] }));
}

/**
 * The same rule useHeadingTracking applies to DOM headings: the last heading
 * at or above the container top, unless the first one below it sits within
 * 60% of the viewport height.
 */
export function activeHeadingAt(
  view: EditorView,
  headings: EditorHeading[],
  scrollEl: HTMLElement,
): string | null {
  const containerTop = scrollEl.getBoundingClientRect().top;
  const threshold = scrollEl.clientHeight * 0.6;
  let lastAbove: string | null = null;
  let firstBelow: string | null = null;
  let firstBelowTop = Infinity;
  for (const h of headings) {
    const top = view.documentTop + view.lineBlockAt(h.pos).top - containerTop;
    if (top <= 0) lastAbove = h.id;
    else if (top < firstBelowTop) {
      firstBelowTop = top;
      firstBelow = h.id;
    }
  }
  return firstBelow !== null && firstBelowTop < threshold ? firstBelow : (lastAbove ?? firstBelow);
}
