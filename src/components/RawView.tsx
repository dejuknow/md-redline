import {
  useRef,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  forwardRef,
  useCallback,
  useMemo,
  useState,
  type RefObject,
} from 'react';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import type { TocHeading } from './MarkdownViewer';
import {
  createFrontmatterRegex,
  getCommentMarkerRanges,
  MDR_MARKER_PREFIX,
} from '../lib/comment-parser';
import { uniqueSlugs } from '../lib/heading-slugs';
import { highlightSearchMatches } from '../lib/search-highlight';
import { smoothScrollTo } from '../lib/smooth-scroll';
import { flashLineJumpTarget } from '../lib/jump-flash';
import { pageCoverFor } from '../lib/pageCover';
import { scrollToExact } from '../lib/scroll-anchor';
import { type DiffLine } from '../lib/diff';
import type { RawPlace } from './RawSheet';

// Markdown syntax highlighting patterns (order matters — first match wins per region)
interface SyntaxRule {
  pattern: RegExp;
  className: string;
}

// Comment markers are handled separately via getCommentMarkerRanges() so
// they get a fresh /g regex per call (no shared lastIndex). The other
// patterns below have no overlap risk because each rule iterates and resets
// independently within the same function scope.
const SYNTAX_RULES: SyntaxRule[] = [
  // Fenced code blocks (``` or ~~~)
  { pattern: /^(`{3,}|~{3,}).*$(?:\n[\s\S]*?)?^(\1)/gm, className: 'raw-code-block' },
  // Inline code
  { pattern: /`[^`\n]+`/g, className: 'raw-inline-code' },
  // Headings
  { pattern: /^#{1,6}\s.*$/gm, className: 'raw-heading' },
  // Bold
  { pattern: /\*\*[^*]+\*\*/g, className: 'raw-bold' },
  // Italic (but not inside bold)
  { pattern: /(?<!\*)\*[^*\n]+\*(?!\*)/g, className: 'raw-italic' },
  // Links [text](url)
  { pattern: /\[([^\]]+)\]\([^)]+\)/g, className: 'raw-link' },
  // Blockquotes
  { pattern: /^>\s.*$/gm, className: 'raw-blockquote' },
  // List markers
  { pattern: /^(\s*)([-*+]|\d+\.)\s/gm, className: 'raw-list-marker' },
  // Horizontal rules (3+ of the same character)
  { pattern: /^(-{3,}|\*{3,}|_{3,})\s*$/gm, className: 'raw-hr' },
  // Table pipes
  { pattern: /^\|.*\|$/gm, className: 'raw-table' },
  // Frontmatter. Shares its pattern with getFrontmatterRange so the raw view
  // and the renderer cannot disagree about what counts: `+++` as well as
  // `---`, CRLF, and trailing whitespace on the fence line.
  { pattern: createFrontmatterRegex('g'), className: 'raw-frontmatter' },
  // HTML comments that are not @comment markers.
  {
    pattern: new RegExp(`<!--(?!${MDR_MARKER_PREFIX})[\\s\\S]*?-->`, 'g'),
    className: 'raw-html-comment',
  },
];

export interface RawViewHandle {
  scrollToComment: (commentId: string) => void;
  scrollToHeading: (headingId: string) => void;
  diffPrev: () => void;
  diffNext: () => void;
  /** Jump to one change, so prev/next carry on from there. */
  diffGoTo: (index: number) => void;
  /**
   * The first source row whose bottom is below the scroller's top: its
   * 1-based line and how far its top sits below the scroller's top. The
   * caller adds `scrollTop` and `exact`.
   */
  topPlace: () => Omit<RawPlace, 'scrollTop' | 'exact'> | null;
  /**
   * Scrolls so source line `line` (1-based) sits `offset` px below the
   * scroller's top. False when that line has no row (the diff's "No changes"
   * panel), so the caller can fall back to a scroll offset.
   */
  showPlace: (place: Pick<RawPlace, 'line' | 'offset'>) => boolean;
  /** Go to line: scrolls source line `line` (1-based) to the top, as a
   *  heading jump does, and flashes its row, calling `beforeScroll` first
   *  (App records the Back entry there). False, calling nothing, when the
   *  line has no row. */
  goToLine: (line: number, beforeScroll?: () => void) => boolean;
  /** The outline's headings, read from the source (a heading source, as the
   *  editors and the rendered viewer are). */
  getHeadings: () => TocHeading[];
  /** The heading the outline marks as current, by the rule the editors use
   *  (activeHeadingAt): the last heading row at or above the scroller's top,
   *  unless the first one below it sits within 60% of the viewport. */
  activeHeadingId: (scrollEl: HTMLElement) => string | null;
}

interface Props {
  rawMarkdown: string;
  searchQuery?: string;
  searchActiveIndex?: number;
  onSearchCount?: (count: number) => void;
  activeCommentId: string | null;
  diffSnapshot?: string | null;
  diffEnabled?: boolean;
  /**
   * Pre-computed diff lines from the App-level useDiffLines hook. RawView
   * no longer recomputes; this guarantees raw and rendered views see the
   * same change set and lets the panel toolbar show the chunk badge before
   * the user enters diff mode.
   */
  diffLines?: DiffLine[] | null;
  /**
   * Maps a 1-indexed clean line number (from a DiffLine's oldLineNo /
   * newLineNo, since the diff is computed on cleanMarkdown) back to a
   * 0-indexed raw line index. Without this, an edit on the body line
   * directly below a comment marker would render the marker row as the
   * changed row in raw view.
   */
  oldCleanToRawLine?: number[];
  newCleanToRawLine?: number[];
  /**
   * Ref attached to the inner scroll container. Lifted out so App-level
   * scroll-bound hooks (heading tracking, drag handles, selection) bind to
   * the actual scrolling element rather than a non-scrolling outer wrapper.
   * RawSheet attaches it to the scroller.
   */
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /**
   * Fold state per marker id, held by the caller so it survives switching
   * between this view and the editor. Folded is the default (baked into the
   * generated HTML); this set holds the user-expanded exceptions.
   */
  expandedMarkerIds: ReadonlySet<string>;
  onToggleMarker: (id: string) => void;
}

export interface DisplayRow {
  type: 'same' | 'added' | 'removed';
  html: string;
  lineNo: number | undefined;
  sourceLineIndex?: number;
  /**
   * A comment-marker line of the new file, put back between the diff's rows.
   * The diff compares the files without markers, so such a row says nothing
   * about where one change ends.
   */
  marker?: true;
}

/**
 * The diff's changes as row ranges: runs of changed rows, which a marker row
 * between two changed rows does not split. The rendered view and the change
 * count both see one change there, since neither has the marker in its diff.
 */
export function diffChunksOf(rows: DisplayRow[]): { startRow: number; endRow: number }[] {
  const chunks: { startRow: number; endRow: number }[] = [];
  let start = -1;
  let lastChanged = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== 'same') {
      if (start < 0) start = i;
      lastChanged = i;
    } else if (!row.marker && start >= 0) {
      chunks.push({ startRow: start, endRow: lastChanged });
      start = -1;
    }
  }
  if (start >= 0) chunks.push({ startRow: start, endRow: lastChanged });
  return chunks;
}

export interface RawRegion {
  start: number;
  end: number;
  className: string;
  id?: string;
  summary?: string;
}
type MarkdownAstNode = {
  type: string;
  depth?: number;
  value?: string;
  alt?: string;
  children?: MarkdownAstNode[];
  position?: {
    start?: {
      line?: number;
      offset?: number;
    };
  };
};

export interface RawHeading {
  id: string;
  text: string;
  level: number;
  lineIndex: number;
}

const rawHeadingProcessor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml', 'toml'])
  .use(remarkGfm);

function extractNodeText(node: MarkdownAstNode): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'html') {
    return node.value ?? '';
  }
  if (node.type === 'image') {
    return node.alt ?? '';
  }
  if (node.type === 'break') {
    return ' ';
  }
  return node.children?.map(extractNodeText).join('') ?? '';
}

export function extractRawHeadings(rawMarkdown: string): RawHeading[] {
  // The parser's ranges, like buildHighlightedHtml, so a heading's outline
  // text keeps a documentation example of the marker format (#123). Removing
  // each marker in place keeps the line numbers the outline maps back to.
  // A marker can span lines, so each removal records where it was and how
  // many line breaks it took, to map a heading back to its raw line.
  let cleanRaw = '';
  let last = 0;
  const removed: Array<{ at: number; breaks: number }> = [];
  for (const range of getCommentMarkerRanges(rawMarkdown)) {
    cleanRaw += rawMarkdown.slice(last, range.start);
    const breaks = rawMarkdown.slice(range.start, range.end).split('\n').length - 1;
    if (breaks > 0) removed.push({ at: cleanRaw.length, breaks });
    last = range.end;
  }
  cleanRaw += rawMarkdown.slice(last);
  const tree = rawHeadingProcessor.parse(cleanRaw) as MarkdownAstNode;
  const headings: Array<{ text: string; level: number; lineIndex: number }> = [];

  const visit = (node: MarkdownAstNode) => {
    if (node.type === 'heading') {
      const line = node.position?.start?.line;
      if (line != null) {
        const offset = node.position?.start?.offset ?? 0;
        const shift = removed.reduce((n, r) => (r.at <= offset ? n + r.breaks : n), 0);
        headings.push({
          text: extractNodeText(node).trim(),
          level: node.depth ?? 1,
          lineIndex: Math.max(0, line - 1 + shift),
        });
      }
    }
    node.children?.forEach(visit);
  };

  visit(tree);

  const ids = uniqueSlugs(headings.map((heading) => heading.text));
  return headings.map((heading, index) => ({
    ...heading,
    id: ids[index],
  }));
}

/**
 * The id and one-line summary a folded marker pill shows, or null when the
 * marker text is not JSON with an id.
 */
export function markerSummary(markerText: string): { id: string; summary: string } | null {
  try {
    const jsonStr = markerText.replace(/^<!-- @comment/, '').replace(/ -->$/, '');
    const parsed = JSON.parse(jsonStr);
    if (!parsed.id) return null;
    const author = typeof parsed.author === 'string' && parsed.author ? parsed.author : 'Comment';
    const text = typeof parsed.text === 'string' ? parsed.text.replace(/\s+/g, ' ').trim() : '';
    const full = text ? `${author}: ${text}` : author;
    const units = [...full];
    const summary = units.length > 44 ? `${units.slice(0, 44).join('').trimEnd()}…` : full;
    return { id: parsed.id, summary };
  } catch {
    return null;
  }
}

/**
 * The non-overlapping, sorted regions that get a highlight class: comment
 * markers first (they have absolute priority), then the syntax rules.
 */
export function rawRegions(raw: string): RawRegion[] {
  // Step 1: Collect comment marker matches first (they have absolute priority)
  const commentRegions: RawRegion[] = [];
  // The parser's ranges, not the bare regex, so a documentation example of the
  // format inside backticks shows as the code it is (#123).
  for (const range of getCommentMarkerRanges(raw)) {
    const region: RawRegion = {
      start: range.start,
      end: range.end,
      className: 'raw-comment-marker',
    };
    const info = markerSummary(raw.slice(range.start, range.end));
    if (info) {
      region.id = info.id;
      region.summary = info.summary;
    }
    commentRegions.push(region);
  }

  // Step 2: Collect other syntax matches, skipping any that overlap comment markers.
  // SYNTAX_RULES holds module-scoped /g regexes; resetting lastIndex is essential
  // because buildHighlightedHtml is called repeatedly (every keystroke). Cloning
  // would also work but is more allocation-heavy.
  const otherRegions: RawRegion[] = [];
  for (const rule of SYNTAX_RULES) {
    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(raw)) !== null) {
      const start = m.index;
      const end = m.index + m[0].length;
      // Skip if this region overlaps any comment marker
      const overlapsComment = commentRegions.some((c) => start < c.end && end > c.start);
      if (!overlapsComment) {
        otherRegions.push({ start, end, className: rule.className });
      }
    }
  }

  // Step 3: Merge and sort all regions
  const allRegions = [...commentRegions, ...otherRegions];
  allRegions.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));

  // Step 4: Remove overlapping regions among non-comment rules (first match wins)
  const filtered: RawRegion[] = [];
  let lastEnd = 0;
  for (const r of allRegions) {
    if (r.start >= lastEnd) {
      filtered.push(r);
      lastEnd = r.end;
    }
  }

  return filtered;
}

/**
 * Build highlighted HTML from raw markdown text.
 * Returns the full HTML string with <span> wrappers for syntax highlighting.
 */
export function buildHighlightedHtml(raw: string): string {
  const filtered = rawRegions(raw);

  // Build HTML string
  const parts: string[] = [];
  let cursor = 0;

  for (const r of filtered) {
    if (r.start > cursor) {
      parts.push(escapeHtml(raw.slice(cursor, r.start)));
    }
    const idAttr = r.id ? ` data-comment-id="${escapeAttr(r.id)}"` : '';
    if (r.summary && r.id) {
      parts.push(
        `<span class="${r.className} raw-marker-folded"${idAttr}>` +
          `<span class="raw-marker-pill">${escapeHtml(r.summary)}</span>` +
          `<span class="raw-marker-json">${escapeHtml(raw.slice(r.start, r.end))}</span>` +
          `</span>`,
      );
    } else {
      parts.push(
        `<span class="${r.className}"${idAttr}>${escapeHtml(raw.slice(r.start, r.end))}</span>`,
      );
    }
    cursor = r.end;
  }

  if (cursor < raw.length) {
    parts.push(escapeHtml(raw.slice(cursor)));
  }

  return parts.join('');
}

/**
 * Split highlighted HTML into per-line segments matching the source line count.
 * Handles spans that cross line boundaries by closing/reopening tags.
 */
export function splitHighlightedHtml(raw: string, fullHtml: string): string[] {
  const lines = raw.split('\n');
  const result: string[] = [];
  let current = '';
  const openTags: string[] = [];
  let i = 0;

  while (i < fullHtml.length) {
    if (fullHtml[i] === '\n') {
      for (let t = openTags.length - 1; t >= 0; t--) {
        current += '</span>';
      }
      result.push(current);
      current = '';
      for (const tag of openTags) {
        current += tag;
      }
      i++;
    } else if (fullHtml[i] === '<') {
      const closeMatch = fullHtml.slice(i).match(/^<\/span>/);
      if (closeMatch) {
        current += closeMatch[0];
        openTags.pop();
        i += closeMatch[0].length;
      } else {
        const openMatch = fullHtml.slice(i).match(/^<span[^>]*>/);
        if (openMatch) {
          current += openMatch[0];
          openTags.push(openMatch[0]);
          i += openMatch[0].length;
        } else {
          current += fullHtml[i];
          i++;
        }
      }
    } else {
      current += fullHtml[i];
      i++;
    }
  }
  for (let t = openTags.length - 1; t >= 0; t--) {
    current += '</span>';
  }
  result.push(current);

  while (result.length < lines.length) result.push('');
  return result;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

export const RawView = forwardRef<RawViewHandle, Props>(function RawView(
  {
    rawMarkdown,
    searchQuery,
    searchActiveIndex,
    onSearchCount,
    activeCommentId,
    diffSnapshot,
    diffEnabled,
    diffLines: diffLinesProp,
    oldCleanToRawLine,
    newCleanToRawLine,
    scrollContainerRef,
    expandedMarkerIds,
    onToggleMarker,
  },
  ref,
) {
  const scrollRef = scrollContainerRef;
  const tableRef = useRef<HTMLDivElement>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout>>(null);
  const [activeDiffChunk, setActiveDiffChunk] = useState(0);

  const toggleMarkerFold = useCallback(
    (e: React.MouseEvent) => {
      const markerEl = (e.target as HTMLElement).closest('.raw-comment-marker');
      if (!markerEl) return;
      const id = markerEl.getAttribute('data-comment-id');
      if (id) onToggleMarker(id);
    },
    [onToggleMarker],
  );

  // Clean up flash timer on unmount
  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const highlightedHtml = useMemo(() => buildHighlightedHtml(rawMarkdown), [rawMarkdown]);
  const rawHeadings = useMemo(() => extractRawHeadings(rawMarkdown), [rawMarkdown]);
  const headingIdsByLine = useMemo(
    () => new Map(rawHeadings.map((heading) => [heading.lineIndex, heading.id])),
    [rawHeadings],
  );

  const lineHtmls = useMemo(
    () => splitHighlightedHtml(rawMarkdown, highlightedHtml),
    [rawMarkdown, highlightedHtml],
  );

  // Diff lines come from the App-level useDiffLines hook so the raw and
  // rendered views are guaranteed to render the same change set.
  const diffLines = diffLinesProp ?? null;

  const oldHighlightedHtml = useMemo(
    () => (diffEnabled && diffSnapshot ? buildHighlightedHtml(diffSnapshot) : ''),
    [diffEnabled, diffSnapshot],
  );

  const oldLineHtmls = useMemo(() => {
    if (!diffEnabled || !diffSnapshot) return [];
    return splitHighlightedHtml(diffSnapshot, oldHighlightedHtml);
  }, [diffEnabled, diffSnapshot, oldHighlightedHtml]);

  const displayRows = useMemo<DisplayRow[]>(() => {
    // Only switch to the diff row layout when the overlay is enabled.
    // diffLines may exist (snapshot present) without the overlay being on —
    // in that case render the normal line list so the chunk count badge
    // can show without altering what the user sees.
    if (!diffEnabled || !diffLines) {
      return lineHtmls.map((html, i) => ({
        type: 'same' as const,
        html,
        lineNo: i + 1,
        sourceLineIndex: i,
      }));
    }
    // The diff is computed on cleanMarkdown (markers stripped), so dl.oldLineNo
    // and dl.newLineNo are clean line numbers. Map them back to raw line
    // indices via the per-snapshot maps before indexing into the raw line HTML
    // arrays — otherwise an edit on a body line just below a comment marker
    // would surface the marker row in the diff overlay.
    //
    // We also re-interleave the new file's marker lines as unchanged context
    // rows so the raw view actually shows what's in the file. Markers stay
    // visible (with their normal highlight) but aren't tracked as diff
    // chunks — comment metadata changes are surfaced in the comments
    // sidebar, not the diff overlay.
    const contentRawIdxSet = new Set<number>(newCleanToRawLine ?? []);
    const totalRawLines = lineHtmls.length;
    const rows: DisplayRow[] = [];
    let nextRawIdx = 0;

    const emitMarkersUpTo = (limitRawIdx: number) => {
      while (nextRawIdx < limitRawIdx && nextRawIdx < totalRawLines) {
        if (!contentRawIdxSet.has(nextRawIdx)) {
          rows.push({
            type: 'same',
            html: lineHtmls[nextRawIdx] ?? '',
            lineNo: nextRawIdx + 1,
            sourceLineIndex: nextRawIdx,
            marker: true,
          });
        }
        nextRawIdx++;
      }
    };

    for (const dl of diffLines) {
      if (dl.type === 'removed') {
        const cleanIdx = (dl.oldLineNo ?? 1) - 1;
        const oldIdx = oldCleanToRawLine?.[cleanIdx] ?? cleanIdx;
        rows.push({
          type: 'removed',
          html: oldLineHtmls[oldIdx] ?? '',
          lineNo: oldIdx + 1,
          sourceLineIndex: undefined,
        });
        // removed lines live in old line space, so don't advance the new-file cursor
        continue;
      }
      const cleanIdx = (dl.newLineNo ?? 1) - 1;
      const newIdx = newCleanToRawLine?.[cleanIdx] ?? cleanIdx;
      // Emit any marker lines that sit between the previous content line and
      // this one in the new raw markdown.
      emitMarkersUpTo(newIdx);
      rows.push({
        type: dl.type,
        html: lineHtmls[newIdx] ?? '',
        lineNo: newIdx + 1,
        sourceLineIndex: newIdx,
      });
      nextRawIdx = newIdx + 1;
    }

    // Trailing marker lines after the last content row.
    emitMarkersUpTo(totalRawLines);

    return rows;
  }, [diffEnabled, diffLines, lineHtmls, oldLineHtmls, oldCleanToRawLine, newCleanToRawLine]);

  // Diff chunks: contiguous groups of changed (added/removed) rows. Computed
  // from displayRows (not diffLines) because we now interleave unchanged
  // marker rows into the display, so the row indices used by prev/next
  // navigation and scroll-to-chunk must reflect the rendered row positions,
  // not the position of changes within the original diff line list.
  const diffChunks = useMemo(() => diffChunksOf(displayRows), [displayRows]);
  // Each changed row's chunk, for the diff strip to measure.
  const chunkIndexByRow = useMemo(() => {
    const byRow = new Map<number, number>();
    diffChunks.forEach((c, index) => {
      for (let r = c.startRow; r <= c.endRow; r++) byRow.set(r, index);
    });
    return byRow;
  }, [diffChunks]);

  // Reset active chunk when diff changes
  useEffect(() => {
    setActiveDiffChunk(0);
  }, [diffChunks.length]);

  // When the user enables the diff overlay, jump to the first change so they
  // land where the action is instead of having to hunt for it. Two RAFs let
  // the new diff rows render before we measure for scroll. We track both RAF
  // handles in a single ref so the effect cleanup can cancel either one.
  useEffect(() => {
    if (!diffEnabled || diffChunks.length === 0) return;
    let outerHandle = 0;
    let innerHandle = 0;
    outerHandle = requestAnimationFrame(() => {
      innerHandle = requestAnimationFrame(() => {
        const chunk = diffChunks[0];
        if (!chunk || !tableRef.current || !scrollRef.current) return;
        const rows = tableRef.current.querySelectorAll('.raw-line');
        const targetRow = rows[chunk.startRow];
        if (!targetRow) return;
        const rowRect = targetRow.getBoundingClientRect();
        const parentRect = scrollRef.current.getBoundingClientRect();
        scrollRef.current.scrollTo({
          top:
            scrollRef.current.scrollTop +
            rowRect.top -
            parentRect.top -
            Math.max(40, pageCoverFor(scrollRef.current)),
          behavior: 'smooth',
        });
      });
    });
    return () => {
      cancelAnimationFrame(outerHandle);
      cancelAnimationFrame(innerHandle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diffEnabled, diffChunks.length]);

  const scrollToDiffChunk = useCallback(
    (index: number) => {
      const chunk = diffChunks[index];
      if (!chunk || !tableRef.current) return;
      const scrollParent = scrollRef.current;
      if (!scrollParent) return;
      const rows = tableRef.current.querySelectorAll('.raw-line');
      const targetRow = rows[chunk.startRow];
      if (!targetRow) return;
      const rowRect = targetRow.getBoundingClientRect();
      const parentRect = scrollParent.getBoundingClientRect();
      scrollParent.scrollTo({
        top:
          scrollParent.scrollTop +
          rowRect.top -
          parentRect.top -
          Math.max(40, pageCoverFor(scrollParent)),
        behavior: 'smooth',
      });
    },
    [diffChunks, scrollRef],
  );

  const handleDiffPrev = useCallback(() => {
    const next = activeDiffChunk > 0 ? activeDiffChunk - 1 : diffChunks.length - 1;
    setActiveDiffChunk(next);
    scrollToDiffChunk(next);
  }, [activeDiffChunk, diffChunks.length, scrollToDiffChunk]);

  const handleDiffNext = useCallback(() => {
    const next = activeDiffChunk < diffChunks.length - 1 ? activeDiffChunk + 1 : 0;
    setActiveDiffChunk(next);
    scrollToDiffChunk(next);
  }, [activeDiffChunk, diffChunks.length, scrollToDiffChunk]);

  const handleDiffGoTo = useCallback(
    (index: number) => {
      if (index < 0 || index >= diffChunks.length) return;
      setActiveDiffChunk(index);
      scrollToDiffChunk(index);
    },
    [diffChunks.length, scrollToDiffChunk],
  );

  // Set innerHTML for each line cell and apply search highlights
  useLayoutEffect(() => {
    if (!tableRef.current) return;
    const codeCells = tableRef.current.querySelectorAll<HTMLElement>('.raw-line-content');
    codeCells.forEach((cell, i) => {
      cell.innerHTML = displayRows[i]?.html || '';
    });

    // Apply search highlights across all content cells (skip removed lines).
    if (searchQuery) {
      const counts: number[] = [];
      codeCells.forEach((cell, i) => {
        if (displayRows[i]?.type === 'removed') {
          counts.push(0);
          return;
        }
        const count = highlightSearchMatches(cell, searchQuery, -1);
        counts.push(count);
      });
      const totalCount = counts.reduce((a, b) => a + b, 0);

      let cumulative = 0;
      codeCells.forEach((cell, i) => {
        if (displayRows[i]?.type === 'removed') return;
        cell.innerHTML = displayRows[i]?.html || '';
        const activeGlobal = searchActiveIndex ?? 0;
        const localActive =
          activeGlobal >= cumulative && activeGlobal < cumulative + counts[i]
            ? activeGlobal - cumulative
            : -1;
        highlightSearchMatches(cell, searchQuery, localActive);
        cumulative += counts[i];
      });
      onSearchCount?.(totalCount);
    } else {
      onSearchCount?.(0);
    }
  }, [displayRows, searchQuery, searchActiveIndex, onSearchCount]);

  // Re-apply fold state after innerHTML replacement. Runs after the
  // innerHTML effect above by declaration order.
  useLayoutEffect(() => {
    if (!tableRef.current) return;
    tableRef.current
      .querySelectorAll<HTMLElement>('.raw-comment-marker[data-comment-id]')
      .forEach((el) => {
        const id = el.getAttribute('data-comment-id')!;
        el.classList.toggle('raw-marker-folded', !expandedMarkerIds.has(id));
      });
  }, [displayRows, expandedMarkerIds]);

  // Highlight active comment marker (only in current content, not removed lines)
  useLayoutEffect(() => {
    if (!tableRef.current) return;

    tableRef.current.querySelectorAll('.raw-comment-marker-active').forEach((el) => {
      el.classList.remove('raw-comment-marker-active');
    });

    if (activeCommentId) {
      const markers = tableRef.current.querySelectorAll(
        `[data-comment-id="${CSS.escape(activeCommentId)}"]`,
      );
      for (const marker of markers) {
        if (!marker.closest('.raw-line-diff-removed')) {
          marker.classList.add('raw-comment-marker-active');
          break;
        }
      }
    }
  }, [activeCommentId, displayRows]);

  /** The inner scroll container (sibling of the toolbar in pinned-toolbar layout). */
  const getScrollParent = useCallback((): HTMLElement | null => scrollRef.current, [scrollRef]);

  const scrollToComment = useCallback(
    (commentId: string) => {
      if (!tableRef.current) return;

      // Defer scroll to next frame so layout is settled
      requestAnimationFrame(() => {
        if (!tableRef.current) return;
        const marker = tableRef.current.querySelector(
          `[data-comment-id="${CSS.escape(commentId)}"]`,
        );
        if (!marker) return;

        const scrollParent = getScrollParent();
        if (scrollParent) {
          const markerRect = marker.getBoundingClientRect();
          const parentRect = scrollParent.getBoundingClientRect();
          const offset = markerRect.top - parentRect.top - parentRect.height / 3;
          smoothScrollTo(scrollParent, scrollParent.scrollTop + offset);
        }

        // Clear previous flash animation
        if (flashTimerRef.current) {
          clearTimeout(flashTimerRef.current);
          tableRef.current?.querySelectorAll('.raw-comment-marker-flash').forEach((el) => {
            el.classList.remove('raw-comment-marker-flash');
          });
        }
        marker.classList.add('raw-comment-marker-flash');
        flashTimerRef.current = setTimeout(
          () => marker.classList.remove('raw-comment-marker-flash'),
          1500,
        );
      });
    },
    [getScrollParent],
  );

  const goToLine = useCallback(
    (line: number, beforeScroll?: () => void): boolean => {
      const row = tableRef.current?.querySelector<HTMLElement>(
        `.raw-line[data-source-line="${line - 1}"]`,
      );
      const scrollParent = getScrollParent();
      if (!row || !scrollParent) return false;
      beforeScroll?.();
      const rowTop = row.getBoundingClientRect().top;
      const parentTop = scrollParent.getBoundingClientRect().top;
      // Below the page notice, while one covers the page's top.
      smoothScrollTo(
        scrollParent,
        scrollParent.scrollTop + rowTop - parentTop - pageCoverFor(scrollParent),
      );
      flashLineJumpTarget(row, scrollParent);
      return true;
    },
    [getScrollParent],
  );

  const scrollToHeading = useCallback(
    (headingId: string) => {
      if (!tableRef.current) return;
      const headingLine = tableRef.current.querySelector(
        `.raw-line[data-heading-id="${CSS.escape(headingId)}"]`,
      );
      if (!headingLine) return;

      const scrollParent = getScrollParent();
      if (scrollParent) {
        const lineRect = headingLine.getBoundingClientRect();
        const parentRect = scrollParent.getBoundingClientRect();
        // Below the page notice, while one covers the page's top.
        smoothScrollTo(
          scrollParent,
          scrollParent.scrollTop + lineRect.top - parentRect.top - pageCoverFor(scrollParent),
        );
        return;
      }

      headingLine.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [getScrollParent],
  );

  const topPlace = useCallback((): Omit<RawPlace, 'scrollTop' | 'exact'> | null => {
    const scroller = scrollRef.current;
    const table = tableRef.current;
    if (!scroller || !table) return null;
    const scrollerTop = scroller.getBoundingClientRect().top;
    for (const row of table.querySelectorAll<HTMLElement>('.raw-line[data-source-line]')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= scrollerTop) continue;
      return { line: Number(row.dataset.sourceLine) + 1, offset: rect.top - scrollerTop };
    }
    return null;
  }, [scrollRef]);

  const showPlace = useCallback(
    ({ line, offset }: Pick<RawPlace, 'line' | 'offset'>): boolean => {
      const scroller = scrollRef.current;
      const row = tableRef.current?.querySelector<HTMLElement>(
        `.raw-line[data-source-line="${line - 1}"]`,
      );
      if (!scroller || !row) return false;
      // To the fraction of a pixel: a `scrollTop` write rounds, which moved
      // the page a device pixel at a page zoom (#462). The row is real, so
      // its place is always trusted (no gap check, no fallback needed).
      const topOf = () => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scrollToExact(scroller, topOf, offset, scroller.scrollTop);
      return true;
    },
    [scrollRef],
  );

  const getHeadings = useCallback(
    (): TocHeading[] => rawHeadings.map(({ id, text, level }) => ({ id, text, level })),
    [rawHeadings],
  );

  const activeHeadingId = useCallback((scrollEl: HTMLElement): string | null => {
    const table = tableRef.current;
    if (!table) return null;
    const containerTop = scrollEl.getBoundingClientRect().top;
    const threshold = scrollEl.clientHeight * 0.6;
    let lastAbove: string | null = null;
    let firstBelow: string | null = null;
    let firstBelowTop = Infinity;
    for (const row of table.querySelectorAll<HTMLElement>('.raw-line[data-heading-id]')) {
      const top = row.getBoundingClientRect().top - containerTop;
      const id = row.dataset.headingId!;
      if (top <= 0) lastAbove = id;
      else if (top < firstBelowTop) {
        firstBelowTop = top;
        firstBelow = id;
      }
    }
    return firstBelow !== null && firstBelowTop < threshold
      ? firstBelow
      : (lastAbove ?? firstBelow);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      scrollToComment,
      scrollToHeading,
      diffPrev: handleDiffPrev,
      diffNext: handleDiffNext,
      diffGoTo: handleDiffGoTo,
      topPlace,
      showPlace,
      goToLine,
      getHeadings,
      activeHeadingId,
    }),
    [
      scrollToComment,
      scrollToHeading,
      handleDiffPrev,
      handleDiffNext,
      handleDiffGoTo,
      topPlace,
      showPlace,
      goToLine,
      getHeadings,
      activeHeadingId,
    ],
  );

  const hasChanges = diffLines ? diffLines.some((l) => l.type !== 'same') : true;
  const onlyCommentsChanged =
    diffEnabled && diffLines && !hasChanges && diffSnapshot !== rawMarkdown;

  if (diffEnabled && diffLines && !hasChanges) {
    return (
      <div className="flex flex-col items-center justify-center text-content-muted py-16">
        <svg
          className="w-12 h-12 mb-3 text-content-faint"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={1.5}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        {onlyCommentsChanged ? (
          <>
            <p className="text-sm font-medium text-content-secondary mb-1">No content changes</p>
            <p className="text-xs text-center leading-relaxed max-w-xs">
              Comment threads were updated.
              <br />
              Open Comments to review.
            </p>
          </>
        ) : (
          <>
            <p className="text-sm font-medium text-content-secondary mb-1">No changes yet</p>
            <p className="text-xs text-center leading-relaxed max-w-xs">
              This view updates automatically when the file is modified.
              <br />
              Hand off to an agent and changes will appear here.
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto">
      <div ref={tableRef} className="raw-view-table" onClick={toggleMarkerFold}>
        {displayRows.map((row, i) => {
          const diffClass =
            row.type === 'added'
              ? 'raw-line-diff-added'
              : row.type === 'removed'
                ? 'raw-line-diff-removed'
                : '';
          return (
            <div
              key={i}
              className={`raw-line ${diffClass}`}
              data-diff-part={row.type === 'same' ? undefined : row.type}
              data-chunk-index={chunkIndexByRow.get(i)}
              data-source-line={row.sourceLineIndex}
              data-heading-id={
                row.sourceLineIndex != null ? headingIdsByLine.get(row.sourceLineIndex) : undefined
              }
            >
              <span className="raw-line-number">{row.lineNo}</span>
              <span className="raw-line-content" />
            </div>
          );
        })}
      </div>
    </div>
  );
});
