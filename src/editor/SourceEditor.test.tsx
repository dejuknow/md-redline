// @vitest-environment jsdom
import { StrictMode, createRef, useLayoutEffect, useRef, type RefObject } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { SourceEditor, type SourceEditorProps } from './SourceEditor';
import type { LiveEditorHandle } from './LiveEditor';
import { EMPTY_FORMAT_STATE } from './blockCommands';
import { extractRawHeadings } from '../components/RawView';

// jsdom's Range has no getClientRects/getBoundingClientRect, which
// CodeMirror's measuring calls; zero-size rects let it degrade quietly.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      toJSON: () => {},
    }) as DOMRect;
}

// Nor has its Element a scrollTo, which smoothScrollTo calls.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = function () {} as typeof Element.prototype.scrollTo;
}

afterEach(cleanup);

const MARKER =
  '<!-- @comment{"id":"c1","anchor":"world","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';

function renderEditor(props: Partial<SourceEditorProps> = {}) {
  const ref = createRef<LiveEditorHandle>();
  const scrollContainerRef = { current: document.createElement('div') };
  const onChange = vi.fn();
  const all: SourceEditorProps = {
    rawMarkdown: 'hello world',
    onChange,
    activeCommentId: null,
    scrollContainerRef,
    expandedMarkerIds: new Set(),
    onToggleMarker: () => {},
    ...props,
  };
  const utils = render(<SourceEditor ref={ref} {...all} />);
  const el = utils.container.querySelector('.cm-editor') as HTMLElement;
  const view = EditorView.findFromDOM(el)!;
  return { ...utils, ref, view, onChange: all.onChange as ReturnType<typeof vi.fn>, all };
}

describe('SourceEditor', () => {
  it('mounts in a raw view column with the edit-mode host attributes', () => {
    const { container } = renderEditor();
    const host = container.querySelector('[data-testid="raw-source-editor"]') as HTMLElement;
    expect(host.classList.contains('raw-view-table')).toBe(true);
    expect(host.classList.contains('raw-source-editor')).toBe(true);
    expect(host.hasAttribute('data-live-editor')).toBe(true);
    expect(host.parentElement?.className).toBe('max-w-3xl mx-auto');
  });

  it('typing reports onChange with the full text', () => {
    const { view, onChange } = renderEditor();
    act(() => {
      view.dispatch({ selection: { anchor: 11 } });
      view.dispatch(view.state.replaceSelection('!'));
    });
    expect(onChange).toHaveBeenLastCalledWith('hello world!');
  });

  it('syncText applies an external change without onChange', () => {
    const { view, ref, onChange } = renderEditor();
    act(() => ref.current!.syncText('hello there world'));
    expect(view.state.doc.toString()).toBe('hello there world');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a new rawMarkdown prop lands without onChange', () => {
    const { view, rerender, all, onChange } = renderEditor();
    rerender(<SourceEditor {...all} rawMarkdown="hello brave world" />);
    expect(view.state.doc.toString()).toBe('hello brave world');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('readOnly refuses input', () => {
    const { view, onChange } = renderEditor({ readOnly: true });
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
    act(() => {
      view.dispatch(view.state.replaceSelection('x'));
    });
    expect(view.state.doc.toString()).toBe('hello world');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('getHeadings matches extractRawHeadings ids', () => {
    const doc = '# Intro\n\nText\n\n## Intro\n\n## Next step\n';
    const { ref } = renderEditor({ rawMarkdown: doc });
    const expected = extractRawHeadings(doc).map(({ id, text, level }) => ({ id, text, level }));
    expect(ref.current!.getHeadings()).toEqual(expected);
    expect(expected.map((h) => h.id)).toEqual(['intro', 'intro-1', 'next-step']);
  });

  it('selectedMarkdown strips marker bytes', () => {
    const doc = `hello ${MARKER}world!`;
    const { view, ref } = renderEditor({ rawMarkdown: doc });
    expect(ref.current!.selectedMarkdown()).toBeNull();
    act(() => view.dispatch({ selection: { anchor: 0, head: doc.length } }));
    expect(ref.current!.selectedMarkdown()).toBe('hello world!');
  });

  it('formatState is EMPTY_FORMAT_STATE and anchorTops is empty', () => {
    const { ref } = renderEditor();
    const h = ref.current!;
    expect(h.formatState()).toBe(EMPTY_FORMAT_STATE);
    expect(h.anchorTops(document.body).size).toBe(0);
    expect(h.diffMarkPieces(document.body)).toEqual([]);
    expect(h.selectSentence()).toBe(false);
    expect(h.getDraftRect('d1')).toBeNull();
    expect(h.viewportAnchor(document.body)).toBeNull();
  });

  it('activeHeadingId names the first heading before it reaches the top, as the rich editor does', () => {
    // The text above the first heading keeps it below the scroller's top.
    const { ref, all } = renderEditor({
      rawMarkdown: 'Intro text\n\nMore text\n\n# First\n\n## Second\n',
    });
    expect(ref.current!.activeHeadingId?.(all.scrollContainerRef.current!)).toBe('first');
  });

  it('rawPlace reports the top line exactly', () => {
    const { ref, all } = renderEditor({ rawMarkdown: 'one\ntwo' });
    const place = ref.current!.rawPlace?.(all.scrollContainerRef.current!);
    expect(place).toMatchObject({ line: 1, exact: true, scrollTop: 0 });
  });

  it('scrollToComment flashes the pill once the scroller is still', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'setTimeout'] });
    try {
      const { view, ref } = renderEditor({ rawMarkdown: `hello ${MARKER}world` });
      act(() => ref.current!.scrollToComment('c1'));
      const pill = () => view.contentDOM.querySelector('.raw-comment-marker') as HTMLElement;
      expect(pill().classList.contains('raw-comment-marker-flash')).toBe(false);
      act(() => vi.advanceTimersByTime(200));
      expect(pill().classList.contains('raw-comment-marker-flash')).toBe(true);
      act(() => vi.advanceTimersByTime(1500));
      expect(pill().classList.contains('raw-comment-marker-flash')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('scrollToComment waits for the scroll to reach the pill before flashing it', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'setTimeout'] });
    try {
      // A few lines down: drawn, but below the top, so the scroll has a way to go.
      const doc = `${'line\n'.repeat(10)}hello ${MARKER}world`;
      const { view, ref, all } = renderEditor({ rawMarkdown: doc });
      // A scroller whose smooth scroll has not started yet: it sits still at
      // the top for a while first.
      const scroller = all.scrollContainerRef.current!;
      let top = 0;
      Object.defineProperty(scroller, 'scrollHeight', { value: 100_000 });
      Object.defineProperty(scroller, 'clientHeight', { value: 300 });
      Object.defineProperty(scroller, 'scrollTop', {
        get: () => top,
        set: (v: number) => (top = v),
      });
      let target = -1;
      scroller.scrollTo = ((opts: ScrollToOptions) => {
        target = opts.top ?? -1;
      }) as typeof scroller.scrollTo;
      act(() => ref.current!.scrollToComment('c1'));
      expect(target).toBeGreaterThan(0);
      const pill = () => view.contentDOM.querySelector('.raw-comment-marker');
      act(() => vi.advanceTimersByTime(200));
      expect(pill()?.classList.contains('raw-comment-marker-flash') ?? false).toBe(false);
      top = target;
      act(() => vi.advanceTimersByTime(200));
      expect(pill()?.classList.contains('raw-comment-marker-flash')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts the scroller scroll-behavior back after a StrictMode double mount', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      const scroller = document.createElement('div');
      scroller.style.scrollBehavior = 'smooth';
      document.body.appendChild(scroller);
      render(
        <StrictMode>
          <SourceEditor
            rawMarkdown={'one\ntwo'}
            onChange={() => {}}
            activeCommentId={null}
            scrollContainerRef={{ current: scroller }}
            initialPlace={{ scrollTop: 0, line: 1, offset: 0, exact: true }}
            expandedMarkerIds={new Set()}
            onToggleMarker={() => {}}
          />
        </StrictMode>,
      );
      expect(scroller.style.scrollBehavior).toBe('auto');
      act(() => vi.advanceTimersByTime(2000));
      expect(scroller.style.scrollBehavior).toBe('smooth');
      scroller.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('finds its scroller when the scroller mounts with it and its ref is not attached yet', () => {
    // A view switch or a reload mounts a new scroller with the editor. React
    // attaches an ancestor's ref after its children's layout effects, so the
    // ref is still empty at the editor's mount (React's dev-mode second
    // mount, which sees it attached, is left out here on purpose).
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      const seen: Array<HTMLElement | null> = [];
      function Probe({ scrollRef }: { scrollRef: RefObject<HTMLDivElement | null> }) {
        useLayoutEffect(() => {
          seen.push(scrollRef.current);
        }, [scrollRef]);
        return null;
      }
      function Host() {
        const scrollRef = useRef<HTMLDivElement>(null);
        return (
          <div ref={scrollRef} data-doc-scroller>
            <Probe scrollRef={scrollRef} />
            <SourceEditor
              rawMarkdown={'one\ntwo\nthree'}
              onChange={() => {}}
              activeCommentId={null}
              scrollContainerRef={scrollRef}
              initialPlace={{ scrollTop: 1234, line: 2, offset: 0, exact: true }}
              expandedMarkerIds={new Set()}
              onToggleMarker={() => {}}
            />
          </div>
        );
      }
      const { container } = render(<Host />);
      const scroller = container.querySelector<HTMLElement>('[data-doc-scroller]')!;
      expect(seen).toEqual([null]);
      // The place was applied to the scroller all the same.
      expect(scroller.scrollTop).toBe(1234);
      act(() => vi.advanceTimersByTime(2000));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the search count, skipping marker bytes', () => {
    const onSearchCount = vi.fn();
    const { rerender, all } = renderEditor({
      rawMarkdown: `hello ${MARKER}world, hello`,
      onSearchCount,
    });
    rerender(<SourceEditor {...all} searchQuery="hello" searchActiveIndex={0} />);
    expect(onSearchCount).toHaveBeenLastCalledWith(2);
    rerender(<SourceEditor {...all} searchQuery="anchor" searchActiveIndex={0} />);
    expect(onSearchCount).toHaveBeenLastCalledWith(0);
  });

  it('expandedMarkerIds unfolds a pill and a pill press calls onToggleMarker', () => {
    const onToggleMarker = vi.fn();
    const doc = `hello ${MARKER}world`;
    const { view, rerender, all } = renderEditor({ rawMarkdown: doc, onToggleMarker });
    const pill = view.contentDOM.querySelector('.raw-marker-pill') as HTMLElement;
    act(() => {
      pill.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(onToggleMarker).toHaveBeenCalledWith('c1');
    rerender(<SourceEditor {...all} expandedMarkerIds={new Set(['c1'])} />);
    expect(view.contentDOM.querySelector('.raw-marker-folded')).toBeNull();
  });
});
