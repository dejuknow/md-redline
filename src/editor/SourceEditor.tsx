import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type RefObject,
} from 'react';
import { Compartment, EditorState, Transaction, type Text } from '@codemirror/state';
import { EditorView, drawSelection, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { commentGuards, activeCommentFacet, markerRanges, type Span } from './comments';
import { markersOutOfCode } from './markersInCode';
import { searchConfig, searchExtension, searchField } from './search';
import { externalSync, minimalReplaces } from './sync';
import { keepMarkersOnUndo, outsideHistory } from './undoMarkers';
import { EMPTY_FORMAT_STATE } from './blockCommands';
import {
  expandedMarkersFacet,
  markerToggle,
  rawLineNumbers,
  rawSourceDecorations,
} from './rawMarkers';
import { pinLineHeightSample, type LiveEditorHandle } from './LiveEditor';
import { activeHeadingAt } from './headings';
import { GLIDE } from './jumps';
import { extractRawHeadings, markerSummary, type RawHeading } from '../components/RawView';
import type { RawPlace } from '../components/RawSheet';
import type { TocHeading } from '../components/MarkdownViewer';
import { smoothScrollTo } from '../lib/smooth-scroll';
import { pageCoverFor } from '../lib/pageCover';
import { scrollToExact } from '../lib/scroll-anchor';
import {
  captureHandoff,
  handoffFits,
  handoffTarget,
  initialState,
  type EditorHandoff,
} from './handoff';
import { scrollerFor } from './scroller';

export interface SourceEditorProps {
  /** Full raw markdown, markers included. The editor buffer IS this text. */
  rawMarkdown: string;
  /** Fired on every buffer change the reader makes, with the full new text. */
  onChange: (next: string) => void;
  activeCommentId: string | null;
  /** The raw view's scroller, shared with the read-only raw view. */
  scrollContainerRef: RefObject<HTMLElement | null>;
  /** Where the read-only raw view was when Edit was pressed. Read at mount
   *  only. Without it the mount is cold and the caller restores the offset. */
  initialPlace?: RawPlace | null;
  /** Take the keyboard on mount. Read at mount only. */
  takeFocus?: boolean;
  /** What the rich editor handed over on a view switch while editing: the
   *  text, caret, place and undo history. Used instead of `initialPlace`
   *  when its text is this one. Read at mount only. */
  handoff?: EditorHandoff | null;
  /** Refuse typing (the trash hold), as edit mode does. */
  readOnly?: boolean;
  /** The marker fold state the read-only raw view shares. */
  expandedMarkerIds: ReadonlySet<string>;
  onToggleMarker: (id: string) => void;
  searchQuery?: string;
  searchActiveIndex?: number;
  onSearchCount?: (n: number) => void;
}

/** Drops the reader's own edits while read-only; host syncs still land. */
const dropLocalChanges = EditorState.transactionFilter.of((tr) =>
  tr.docChanged && !tr.annotation(externalSync) ? [] : tr,
);

function editability(readOnly: boolean) {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    readOnly ? dropLocalChanges : [],
  ];
}

/** CodeMirror's synchronous layout pass: not in the public typings, but it
 *  is what requestMeasure schedules (see restoreAnchor in LiveEditor). */
function measure(view: EditorView): void {
  (view as unknown as { measure?: () => void }).measure?.();
}

/** Screen y of the top of the line holding `pos`. Source lines have no
 *  padding, so the line block's top is the text's top. */
function lineTop(view: EditorView, pos: number): number {
  return view.documentTop + view.lineBlockAt(pos).top;
}

/** Screen y of the top of the row holding `pos` (a wrapped line's later
 *  row), or of its line until that row is drawn. */
function rowTop(view: EditorView, pos: number): number {
  return view.coordsAtPos(pos)?.top ?? lineTop(view, pos);
}

/** Glides to a match of the search, in the middle of the page. CodeMirror only
 *  guesses at where a line it has not drawn is, so the page first goes to a
 *  little short of one at once, where the line is drawn, and glides from
 *  there (as `jumps` does in the edit view). */
function glideToMatch(view: EditorView, pos: number, scrollEl: HTMLElement | null): void {
  if (!scrollEl) return;
  const away = () => {
    const cover = pageCoverFor(scrollEl);
    const row = view.coordsAtPos(pos);
    const top = row?.top ?? lineTop(view, pos);
    const height = row ? row.bottom - row.top : view.defaultLineHeight;
    const place = cover + (scrollEl.clientHeight - cover) / 2 - height / 2;
    return { by: top - scrollEl.getBoundingClientRect().top - place, drawn: row !== null };
  };
  let { by, drawn } = away();
  for (let tries = 0; !drawn && tries < 5; tries += 1) {
    scrollEl.scrollTo({
      top: scrollEl.scrollTop + by - Math.sign(by) * GLIDE,
      behavior: 'instant',
    });
    measure(view);
    ({ by, drawn } = away());
  }
  smoothScrollTo(scrollEl, scrollEl.scrollTop + by);
}

/**
 * Walks the scroller down the document a window at a time with a layout
 * pass at each stop, so every line has a measured height rather than
 * CodeMirror's estimate (bounded, as LiveEditor's restore walk is). True when
 * the walk reached the bottom, so the whole document is measured.
 */
function measureWalk(view: EditorView, scrollEl: HTMLElement): boolean {
  const step = Math.max(scrollEl.clientHeight, 200);
  for (let y = 0, passes = 0; passes < 40; y += step, passes += 1) {
    scrollEl.scrollTop = y;
    measure(view);
    if (y >= scrollEl.scrollHeight - scrollEl.clientHeight) return true;
  }
  return false;
}

/**
 * Where the editor is looking, as RawView's `topPlace` reports it: the first
 * line whose bottom is below the scroller's top, its 1-based number and how
 * far its top sits below the scroller's top. Exact: the editor lays lines
 * out as the read-only raw view does, so the scroll offset carries over.
 */
export function rawTopPlace(view: EditorView, scrollEl: HTMLElement): RawPlace {
  const top = scrollEl.getBoundingClientRect().top;
  const doc = view.state.doc;
  let block = view.lineBlockAtHeight(top - view.documentTop);
  if (view.documentTop + block.bottom <= top && block.to < doc.length) {
    block = view.lineBlockAt(block.to + 1);
  }
  return {
    scrollTop: scrollEl.scrollTop,
    line: doc.lineAt(block.from).number,
    offset: view.documentTop + block.top - top,
    exact: true,
  };
}

/** Position of the first line whose top is at or below the scroller's top. */
function firstLineInView(view: EditorView, scrollEl: HTMLElement): number {
  const top = scrollEl.getBoundingClientRect().top;
  const doc = view.state.doc;
  const block = view.lineBlockAtHeight(top - view.documentTop);
  if (view.documentTop + block.top < top - 0.5 && block.to < doc.length) return block.to + 1;
  return block.from;
}

/**
 * Puts the place the read-only raw view had back in this editor, before the
 * first paint. The offset is kept exactly, to the fraction of a pixel, when
 * the walk measured the whole document and the raw view had no diff rows;
 * otherwise the place's line is put at its offset with LiveEditor's
 * correction loop, and a few frames then absorb any residual as later
 * measurements settle. With `row` (a handed
 * caret), that position's own row is put at the offset instead of its
 * line's top.
 */
function restorePlace(
  view: EditorView,
  scrollEl: HTMLElement,
  place: RawPlace,
  current: () => EditorView | null,
  row?: number,
): void {
  const exact = measureWalk(view, scrollEl) && place.exact;
  const doc = view.state.doc;
  const pos = row ?? doc.line(Math.min(Math.max(1, place.line), doc.lines)).from;
  // A glyph's box starts below its line's top (the line height's leading),
  // so only a handed caret is measured by its row.
  const top = row === undefined ? lineTop : rowTop;
  const placed = (v: EditorView) =>
    top(v, Math.min(pos, v.state.doc.length)) - scrollEl.getBoundingClientRect().top;
  const delta = (v: EditorView) => placed(v) - place.offset;
  // Exact to the fraction of a pixel: the raw view's scrollTop reads rounded
  // (#462). A line that sits a pixel or more off falls back to scrollTop.
  if (exact) scrollToExact(scrollEl, () => placed(view), place.offset, place.scrollTop, 1);
  else scrollEl.scrollTop = place.scrollTop;
  measure(view);
  if (!exact) {
    for (let i = 0; i < 6; i++) {
      const d = delta(view);
      // The container rounds scrollTop to device pixels, so a residual
      // smaller than that cannot be corrected.
      if (Math.abs(d) < 0.25) break;
      scrollEl.scrollTop += d;
      measure(view);
    }
  }
  let passes = 0;
  let settled = 0;
  let lastHeight = -1;
  let expected = scrollEl.scrollTop;
  const step = () => {
    const v = current();
    // Anything else moving the scroller (the reader, a jump) ends the loop.
    if (v !== view || !scrollEl.isConnected || Math.abs(scrollEl.scrollTop - expected) > 1) return;
    const d = exact ? 0 : delta(v);
    if (Math.abs(d) > 1) scrollEl.scrollTop += d;
    expected = scrollEl.scrollTop;
    const height = scrollEl.scrollHeight;
    settled = Math.abs(d) <= 1 && height === lastHeight ? settled + 1 : 0;
    lastHeight = height;
    passes += 1;
    if (settled < 8 && passes < 60) requestAnimationFrame(step);
  };
  step();
}

/** `span`'s text with every comment-marker byte removed. */
function visibleText(doc: string, span: Span): string {
  let out = '';
  let pos = span.from;
  for (const marker of markerRanges(doc)) {
    if (marker.to <= pos || marker.from >= span.to) continue;
    out += doc.slice(pos, Math.max(marker.from, pos));
    pos = Math.min(Math.max(marker.to, pos), span.to);
  }
  return out + doc.slice(pos, span.to);
}

/**
 * The raw view's text as a plain CodeMirror 6 editor: every byte shown and
 * editable except comment markers, which are RawView's folded pills, atomic
 * and guarded by the edit-mode comment filters. It lays text out as the
 * read-only raw view does (same column, font, gutter and wrapping), so
 * toggling Edit there moves nothing, and implements `LiveEditorHandle` so the
 * host mounts it through the same ref as the rich editor.
 */
export const SourceEditor = forwardRef<LiveEditorHandle, SourceEditorProps>(function SourceEditor(
  {
    rawMarkdown,
    onChange,
    activeCommentId,
    scrollContainerRef,
    initialPlace,
    takeFocus,
    handoff,
    readOnly = false,
    expandedMarkerIds,
    onToggleMarker,
    searchQuery,
    searchActiveIndex,
    onSearchCount,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const activeCompartment = useRef(new Compartment());
  const searchCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  const expandedCompartment = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const toggleRef = useRef(onToggleMarker);
  toggleRef.current = onToggleMarker;
  const searchCountRef = useRef(onSearchCount);
  searchCountRef.current = onSearchCount;
  const lastCountRef = useRef(-1);
  const headingsCache = useRef<{ doc: Text | null; headings: RawHeading[] }>({
    doc: null,
    headings: [],
  });
  const flashRef = useRef<{
    raf: number;
    timer: ReturnType<typeof setTimeout> | null;
    el: Element | null;
  }>({
    raf: 0,
    timer: null,
    el: null,
  });

  const headingsFor = (doc: Text): RawHeading[] => {
    const c = headingsCache.current;
    if (c.doc === doc) return c.headings;
    const headings = extractRawHeadings(doc.toString());
    headingsCache.current = { doc, headings };
    return headings;
  };

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      dispatchTransactions: keepMarkersOnUndo,
      // A view switch while editing hands over the text, caret and history.
      state: initialState({
        doc: rawMarkdown,
        handoff,
        extensions: [
          // Scrolls (the caret kept in view, jumps) land below the page notice.
          EditorView.scrollMargins.of((view) => ({ top: pageCoverFor(view.dom) })),
          history(),
          drawSelection(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          // RawView's tab stops: its pre-wrap cells inherit Tailwind's
          // preflight `tab-size: 4` from the root.
          EditorState.tabSize.of(4),
          rawLineNumbers(),
          EditorView.lineWrapping,
          commentGuards(),
          markersOutOfCode,
          outsideHistory,
          rawSourceDecorations(),
          expandedCompartment.current.of(expandedMarkersFacet.of(expandedMarkerIds)),
          // One stable function, so a new callback identity never rebuilds
          // the pills.
          markerToggle.of((id) => toggleRef.current(id)),
          activeCompartment.current.of(activeCommentFacet.of(activeCommentId)),
          searchCompartment.current.of(
            searchConfig.of({ query: searchQuery ?? '', activeIndex: searchActiveIndex ?? -1 }),
          ),
          searchExtension(),
          editableCompartment.current.of(editability(readOnly)),
          EditorView.updateListener.of((u) => {
            // Host syncs (a comment inserted, an agent's write) are not the
            // reader's edits and must not be saved back as theirs.
            if (u.docChanged && !u.transactions.some((tr) => tr.annotation(externalSync)))
              onChangeRef.current(u.state.doc.toString());
            const s = u.state.field(searchField);
            if (
              s !== u.startState.field(searchField) &&
              s.matches.length !== lastCountRef.current
            ) {
              lastCountRef.current = s.matches.length;
              searchCountRef.current?.(s.matches.length);
            }
            // Only a new query or active index scrolls, never a keystroke
            // that shifts the matches while find stays open.
            if (u.startState.facet(searchConfig) !== u.state.facet(searchConfig)) {
              const hit = s.matches[u.state.facet(searchConfig).activeIndex];
              if (hit) {
                queueMicrotask(() => {
                  // The view may have been destroyed (unmount) in between.
                  if (viewRef.current !== u.view) return;
                  glideToMatch(u.view, hit.from, scrollerFor(u.view.dom, scrollContainerRef));
                });
              }
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    pinLineHeightSample(view);
    // Not the ref: on a view switch or a reload the scroller mounts with
    // this editor and its ref is attached only after this effect.
    const scrollEl = scrollerFor(host, scrollContainerRef);
    const takesFocus = () => {
      const active = document.activeElement;
      return !(
        active instanceof HTMLElement &&
        !view.dom.contains(active) &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)
      );
    };
    const handed = handoffFits(handoff, rawMarkdown) ? handoff : null;
    if (handed) {
      // The caret came with the state. The page goes where the rich editor
      // had it: the caret's row at its height, or the top line at the top
      // (the walk measures the lines first, the scroller clamps the rest).
      if (scrollEl) {
        const target = handoffTarget(handed);
        const doc = view.state.doc;
        restorePlace(
          view,
          scrollEl,
          {
            scrollTop: scrollEl.scrollTop,
            line: doc.lineAt(Math.min(target.pos, doc.length)).number,
            offset: target.y,
            exact: false,
          },
          () => viewRef.current,
          handed.caretTop !== null ? target.pos : undefined,
        );
      }
      // The switch was the reader's, so the editor takes the keyboard.
      if (takesFocus()) view.focus();
    } else if (scrollEl && initialPlace) {
      // The Edit toggle in the raw view: this editor owns the restore, then
      // the caret goes to the first line in view without moving the page.
      restorePlace(view, scrollEl, initialPlace, () => viewRef.current);
      view.dispatch({ selection: { anchor: firstLineInView(view, scrollEl) } });
      if (takeFocus && takesFocus()) view.focus();
    } else if (scrollEl) {
      // A cold mount (a tab switch, a reload): measure the lines, then leave
      // the offset where it was for the caller's scroll memory to restore.
      const prevTop = scrollEl.scrollTop;
      measureWalk(view, scrollEl);
      scrollEl.scrollTop = prevTop;
      measure(view);
    }
    const flash = flashRef.current;
    return () => {
      cancelAnimationFrame(flash.raf);
      if (flash.timer) clearTimeout(flash.timer);
      view.destroy();
      viewRef.current = null;
    };
    // The view is created once; props are pushed in through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External text lands as the smallest replaces, kept out of the undo
  // history, as in LiveEditor.
  const syncText = useCallback((text: string) => {
    const view = viewRef.current;
    if (!view) return;
    const changes = minimalReplaces(view.state.doc.toString(), text);
    if (!changes) return;
    view.dispatch({
      changes,
      annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
    });
  }, []);
  useEffect(() => syncText(rawMarkdown), [rawMarkdown, syncText]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableCompartment.current.reconfigure(editability(readOnly)),
    });
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: expandedCompartment.current.reconfigure(expandedMarkersFacet.of(expandedMarkerIds)),
    });
  }, [expandedMarkerIds]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: activeCompartment.current.reconfigure(activeCommentFacet.of(activeCommentId)),
    });
  }, [activeCommentId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // Reopening find after a close must re-report even an unchanged count.
    if (searchQuery === undefined) lastCountRef.current = -1;
    view.dispatch({
      effects: searchCompartment.current.reconfigure(
        searchConfig.of({ query: searchQuery ?? '', activeIndex: searchActiveIndex ?? -1 }),
      ),
    });
  }, [searchQuery, searchActiveIndex]);

  /** Flashes the marker's pill once the scroller has reached `target` and
   *  stopped there, re-querying the DOM then, so an off-screen pill flashes
   *  too. A smooth scroll can sit still for a few frames before it starts,
   *  so stillness alone is not arrival; and a pill not drawn yet is waited
   *  for. Both give up after about two seconds (the reader scrolled away). */
  const flashWhenSettled = (id: string, target: number | null) => {
    const flash = flashRef.current;
    cancelAnimationFrame(flash.raf);
    if (flash.timer) {
      clearTimeout(flash.timer);
      flash.el?.classList.remove('raw-comment-marker-flash');
      flash.timer = null;
    }
    const scrollEl = scrollContainerRef.current;
    let last = Number.NaN;
    let still = 0;
    let frames = 0;
    const wait = () => {
      const top = scrollEl?.scrollTop ?? 0;
      const arrived = target === null || Math.abs(top - target) <= 2;
      still = arrived && top === last ? still + 1 : 0;
      last = top;
      frames += 1;
      if (still < 2 && frames < 120) {
        flash.raf = requestAnimationFrame(wait);
        return;
      }
      flash.raf = requestAnimationFrame(() => {
        const view = viewRef.current;
        const el = [
          ...(view?.contentDOM.querySelectorAll('.raw-comment-marker[data-comment-id]') ?? []),
        ].find((m) => m.getAttribute('data-comment-id') === id);
        if (!el) {
          if (frames < 120) flash.raf = requestAnimationFrame(wait);
          return;
        }
        el.classList.add('raw-comment-marker-flash');
        flash.el = el;
        flash.timer = setTimeout(() => {
          el.classList.remove('raw-comment-marker-flash');
          flash.timer = null;
        }, 1500);
      });
    };
    flash.raf = requestAnimationFrame(wait);
  };

  useImperativeHandle(ref, () => ({
    syncText,
    focus: () => viewRef.current?.focus(),
    scrollToComment: (id) => {
      const view = viewRef.current;
      if (!view) return;
      const text = view.state.doc.toString();
      const marker = markerRanges(text).find(
        (m) => markerSummary(text.slice(m.from, m.to))?.id === id,
      );
      if (!marker) return;
      const scrollEl = scrollContainerRef.current;
      let target: number | null = null;
      if (scrollEl) {
        // A third of the way down, as RawView puts it; by geometry, so a
        // line CodeMirror has not drawn is reached too.
        const rect = scrollEl.getBoundingClientRect();
        const offset = lineTop(view, marker.from) - rect.top - rect.height / 3;
        const reach = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        target = Math.min(Math.max(0, scrollEl.scrollTop + offset), reach);
        smoothScrollTo(scrollEl, target);
      }
      flashWhenSettled(id, target);
    },
    getHeadings: (): TocHeading[] => {
      const view = viewRef.current;
      if (!view) return [];
      return headingsFor(view.state.doc).map(({ id, text, level }) => ({ id, text, level }));
    },
    // The rich editor's rule (activeHeadingAt), so the outline follows the
    // same heading in both editors, the top of the document included.
    activeHeadingId: (scrollEl) => {
      const view = viewRef.current;
      if (!view) return null;
      const doc = view.state.doc;
      const headings = headingsFor(doc)
        .filter((h) => h.lineIndex < doc.lines)
        .map(({ id, text, level, lineIndex }) => ({
          id,
          text,
          level,
          pos: doc.line(lineIndex + 1).from,
        }));
      return activeHeadingAt(view, headings, scrollEl);
    },
    // The breadcrumb that asks is not shown over the source.
    pastFirstHeading: () => false,
    scrollToHeading: (id) => {
      const view = viewRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!view || !scrollEl) return;
      const doc = view.state.doc;
      const h = headingsFor(doc).find((x) => x.id === id);
      if (!h || h.lineIndex + 1 > doc.lines) return;
      const y = lineTop(view, doc.line(h.lineIndex + 1).from);
      smoothScrollTo(
        scrollEl,
        scrollEl.scrollTop + y - scrollEl.getBoundingClientRect().top - pageCoverFor(scrollEl),
      );
    },
    // Raw places are kept by scroll offset (rawPlace), not by clean text.
    viewportAnchor: () => null,
    rawPlace: (scrollEl) => (viewRef.current ? rawTopPlace(viewRef.current, scrollEl) : null),
    // Nothing is held open here to settle first.
    handoff: (scrollEl) => (viewRef.current ? captureHandoff(viewRef.current, scrollEl) : null),
    selectedMarkdown: () => {
      const view = viewRef.current;
      if (!view) return null;
      const r = view.state.selection.main;
      if (r.empty) return null;
      return visibleText(view.state.doc.toString(), { from: r.from, to: r.to });
    },
    // Not in the source editor: no comment rail, formatting, diff overlay
    // or drafts there.
    anchorTops: () => new Map(),
    selectSentence: () => false,
    format: () => {},
    formatState: () => EMPTY_FORMAT_STATE,
    diffNext: () => {},
    diffPrev: () => {},
    diffGoTo: () => {},
    diffMarkPieces: () => [],
    getDraftRect: () => null,
    revealDraft: () => {},
  }));

  return (
    <div className="max-w-3xl mx-auto">
      <div
        ref={hostRef}
        className="raw-view-table raw-source-editor"
        data-testid="raw-source-editor"
        data-live-editor
      />
    </div>
  );
});
