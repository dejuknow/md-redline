// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup, waitFor } from '@testing-library/react';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { cursorCharRight, undo } from '@codemirror/commands';
import { LiveEditor, type LiveEditorHandle } from './LiveEditor';
import { searchField } from './search';
import { blockWidgetsField } from './blockWidgets';
import { extractHeadings } from './headings';
import { setFocus } from './richMarkdown';

// jsdom has no Element.scrollTo, which the place restore uses to reach a
// fraction of a pixel; every browser the app runs in has it.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
    const y = typeof args[0] === 'number' ? (args[1] as number) : (args[0] as ScrollToOptions)?.top;
    if (typeof y === 'number') this.scrollTop = y;
  } as Element['scrollTo'];
}

// The glued-marker repair's parse can be made to lag (slowParses), to drive
// its retries.
const parse = vi.hoisted(() => ({ slowParses: 0 }));
vi.mock('./comments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./comments')>();
  return {
    ...actual,
    moveGluedMarkers: vi.fn((view: EditorView) => {
      if (parse.slowParses > 0) {
        parse.slowParses--;
        return false;
      }
      return actual.moveGluedMarkers(view);
    }),
  };
});

vi.mock('./headings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./headings')>();
  return { ...actual, extractHeadings: vi.fn(actual.extractHeadings) };
});

// jsdom's Range doesn't implement getClientRects/getBoundingClientRect, which
// CodeMirror's own line-wrap measurement calls on every long or wrapped
// document. Stub both so that internal pass degrades to zero-size rects
// instead of throwing.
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

// Unmounts after every test so LiveEditor's cleanup effect destroys the
// EditorView; otherwise its pending measurement rAF fires after teardown
// against a jsdom that doesn't implement getClientRects.
afterEach(cleanup);

function viewOf(container: HTMLElement): EditorView {
  const el = container.querySelector('.cm-editor') as HTMLElement;
  return EditorView.findFromDOM(el)!;
}

describe('LiveEditor', () => {
  it('applies a prop change as one replace, keeps the cursor, and is not undoable', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <LiveEditor
        rawMarkdown="hello world"
        onChange={onChange}
        activeCommentId={null}
        onHighlightClick={() => {}}
      />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 11 } }));
    // A real keystroke's transaction carries its own new selection (the
    // input handler computes it); a bare `changes` spec has no such handler
    // to derive one from, so it is given explicitly here too, placing the
    // cursor after the typed character rather than CodeMirror's default of
    // leaving an insertion-at-cursor mapping stay put.
    act(() => view.dispatch({ changes: { from: 11, insert: '!' }, selection: { anchor: 12 } }));
    expect(onChange).toHaveBeenLastCalledWith('hello world!');
    // A JSX attribute string doesn't support backslash escapes, so the marker
    // JSON is built as a JS string and passed through an expression container.
    const withMarker =
      'hello <!-- @comment{"id":"a","anchor":"world","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->world!';
    rerender(
      <LiveEditor
        rawMarkdown={withMarker}
        onChange={onChange}
        activeCommentId={null}
        onHighlightClick={() => {}}
      />,
    );
    // The rerender's prop-driven sync must not itself report through onChange
    // (it would let a tab switch clobber another tab's just-synced save), so
    // the typed "!" is still the only call.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toContain('@comment');
    // The cursor stays after the exclamation mark.
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    act(() => {
      undo(view);
    });
    // Undo removed the typed "!" but the marker (external) stays.
    expect(view.state.doc.toString()).toContain('@comment');
    expect(view.state.doc.toString().endsWith('world')).toBe(true);
  });

  it('reports an anchor top for a comment far below the viewport', () => {
    const filler = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n\n');
    const doc = `${filler}\n\n<!-- @comment{"id":"far","anchor":"end","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->end`;
    const ref = React.createRef<LiveEditorHandle>();
    const { container } = render(
      <div style={{ height: 300, overflow: 'auto' }}>
        <LiveEditor
          ref={ref}
          rawMarkdown={doc}
          onChange={() => {}}
          activeCommentId={null}
          onHighlightClick={() => {}}
        />
      </div>,
    );
    const tops = ref.current!.anchorTops(container);
    expect(tops.get('far')).toBeGreaterThan(0);
  });

  it('re-scrolls to a search hit only when the query or active index changes, not on every keystroke', async () => {
    const scrollSpy = vi.spyOn(EditorView, 'scrollIntoView');
    const { container, rerender } = render(
      <LiveEditor
        rawMarkdown="alpha beta\n\nalpha"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        searchQuery="alpha"
        searchActiveIndex={0}
      />,
    );
    const view = viewOf(container);
    // Mounting itself reconfigures the search compartment once (the
    // useEffect that pushes props into it also fires on the first render),
    // which scrolls to the initial hit. Let that settle before measuring.
    await act(async () => {
      await Promise.resolve();
    });
    scrollSpy.mockClear();

    // A keystroke shifts match positions (the field rebuilds on docChanged)
    // but must not re-center the viewport.
    act(() => {
      view.dispatch({ changes: { from: 0, insert: 'x' } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(scrollSpy).not.toHaveBeenCalled();

    // Cycling to the next hit (an active-index change) must scroll.
    rerender(
      <LiveEditor
        rawMarkdown="xalpha beta\n\nalpha"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        searchQuery="alpha"
        searchActiveIndex={1}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    scrollSpy.mockRestore();
  });

  it('moves the cursor into a collapsed table so an active hit it does not show opens to source', async () => {
    const tableDoc = 'intro\n\n| a | b |\n|---|---|\n| [x](alpha) | 2 |';
    // The search box holds focus while a query is active; the editor must
    // leave it there on mount.
    const box = document.createElement('input');
    document.body.appendChild(box);
    box.focus();
    const { container } = render(
      <LiveEditor
        rawMarkdown={tableDoc}
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        searchQuery="alpha"
        searchActiveIndex={0}
      />,
    );
    const view = viewOf(container);
    await waitFor(() => expect(view.state.selection.main.head).toBeGreaterThan(0));
    const matches = view.state.field(searchField).matches;
    expect(matches).toHaveLength(1);
    expect(view.state.selection.main.head).toBe(matches[0].from);
    // The search opens the table where nothing in it shows the match: no
    // collapsed-widget decoration should still cover the hit, even though
    // the search box, not the editor, holds real DOM focus.
    let stillCollapsed = false;
    view.state.field(blockWidgetsField).between(matches[0].from, matches[0].from, () => {
      stillCollapsed = true;
    });
    expect(stillCollapsed).toBe(false);
    expect(view.hasFocus).toBe(false);
    box.remove();
  });

  it('does not move the cursor for an active hit outside any collapsed block', async () => {
    const box = document.createElement('input');
    document.body.appendChild(box);
    box.focus();
    const { container } = render(
      <LiveEditor
        rawMarkdown="alpha\n\nbeta"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        searchQuery="alpha"
        searchActiveIndex={0}
      />,
    );
    const view = viewOf(container);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.state.selection.main.head).toBe(0);
    expect(view.hasFocus).toBe(false);
    box.remove();
  });

  it('caches extracted headings per document instead of re-walking the syntax tree every call', () => {
    const ref = React.createRef<LiveEditorHandle>();
    const { container } = render(
      <LiveEditor
        ref={ref}
        rawMarkdown="# One\n\ntext\n\n## Two"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
      />,
    );
    const view = viewOf(container);
    vi.mocked(extractHeadings).mockClear();

    ref.current!.getHeadings();
    ref.current!.getHeadings();
    ref.current!.activeHeadingId(container);
    expect(extractHeadings).toHaveBeenCalledTimes(1);

    act(() => {
      view.dispatch({ changes: { from: 0, insert: 'x' } });
    });
    ref.current!.getHeadings();
    expect(extractHeadings).toHaveBeenCalledTimes(2);
  });

  it('paints the committed selection while selectionText is set', () => {
    const { container, rerender } = render(
      <LiveEditor
        rawMarkdown="one two three"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        selectionText={null}
        selectionOffset={null}
      />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 4, head: 7 } }));
    // CodeMirror's domEventHandlers facet binds to view.contentDOM, not
    // document (unlike useSelection's own listener), so the mouseup has to
    // target that element to be seen at all.
    act(() => {
      view.contentDOM.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    rerender(
      <LiveEditor
        rawMarkdown="one two three"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        selectionText="two"
        selectionOffset={4}
      />,
    );
    const mark = container.querySelector('mark.selection-highlight');
    expect(mark?.textContent).toBe('two');
    rerender(
      <LiveEditor
        rawMarkdown="one two three"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        selectionText={null}
        selectionOffset={null}
      />,
    );
    expect(container.querySelector('mark.selection-highlight')).toBeNull();
  });

  it.each([
    [
      'with bold and a link',
      'one **two** [three](https://x.example) `4`',
      [0, 42],
      'one two three 4',
    ],
    ['that ends inside bold', 'one **two three** four', [0, 9], 'one two'],
    ['over numbered items', '1) one **two**\n2) three', [3, 23], 'one two\n\nthree'],
    ['of signs alone', 'so **✅** → **🚀** then', [3, 17], '✅ → 🚀'],
    ['that ends in the call to a note', 'one two[^ab], three\n\n[^ab]: Note', [0, 10], 'one two'],
    ['that begins in one', 'one two[^ab], three\n\n[^ab]: Note', [10, 19], ', three'],
  ])(
    'paints a selection %s, whose text has none of their marks',
    (_, doc, [anchor, head], said) => {
      const props = { onChange: () => {}, activeCommentId: null, onHighlightClick: () => {} };
      const { container, rerender } = render(
        <LiveEditor rawMarkdown={doc} {...props} selectionText={null} selectionOffset={null} />,
      );
      const view = viewOf(container);
      act(() => view.dispatch({ selection: { anchor, head } }));
      act(() => {
        view.contentDOM.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      rerender(
        <LiveEditor rawMarkdown={doc} {...props} selectionText={said} selectionOffset={0} />,
      );
      const marks = [...container.querySelectorAll('mark.selection-highlight')];
      const painted = marks.map((m) => m.textContent).join('');
      for (const word of said.split(/\s+/)) expect(painted).toContain(word);
    },
  );

  it('does not paint when selectionText does not match the mouse-recorded range', () => {
    // A selectionText from somewhere the editor never saw (e.g. a Mermaid
    // SVG label) must not paint over whatever the mouse last selected here.
    const { container, rerender } = render(
      <LiveEditor
        rawMarkdown="one two three"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        selectionText={null}
        selectionOffset={null}
      />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 4, head: 7 } }));
    act(() => {
      view.contentDOM.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    rerender(
      <LiveEditor
        rawMarkdown="one two three"
        onChange={() => {}}
        activeCommentId={null}
        onHighlightClick={() => {}}
        selectionText="three"
        selectionOffset={8}
      />,
    );
    expect(container.querySelector('mark.selection-highlight')).toBeNull();
  });

  describe('read-only (a file on its way to the Trash)', () => {
    const tableDoc = 'intro\n\n| a | b |\n|---|---|\n| alpha | 2 |\n\nafter';

    function mount(readOnly: boolean, rawMarkdown = tableDoc) {
      const onChange = vi.fn();
      const props = {
        onChange,
        activeCommentId: null,
        onHighlightClick: () => {},
      };
      const r = render(<LiveEditor rawMarkdown={rawMarkdown} readOnly={readOnly} {...props} />);
      const rerender = (next: { readOnly: boolean; rawMarkdown?: string }) =>
        r.rerender(
          <LiveEditor
            rawMarkdown={next.rawMarkdown ?? rawMarkdown}
            readOnly={next.readOnly}
            {...props}
          />,
        );
      return { ...r, rerender, onChange, view: viewOf(r.container) };
    }

    const settle = () =>
      act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });

    function pressCell(container: HTMLElement, text: string) {
      const cell = [...container.querySelectorAll<HTMLElement>('.cm-md-block-table td')].find(
        (c) => c.textContent?.trim() === text,
      )!;
      expect(cell).toBeTruthy();
      act(() => {
        cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      });
      return cell;
    }

    it('drops changes a command dispatches, history included, and lets a sync from outside in', () => {
      const { view, rerender, onChange } = mount(true, 'hello');
      act(() => view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' }));
      // Not marked as typing at all: a command's own dispatch.
      act(() => view.dispatch({ changes: { from: 0, insert: '>' } }));
      expect(view.state.doc.toString()).toBe('hello');
      expect(undo(view)).toBe(false);
      rerender({ readOnly: true, rawMarkdown: 'hello from disk' });
      expect(view.state.doc.toString()).toBe('hello from disk');
      expect(onChange).not.toHaveBeenCalled();
      // Taking typing again once the trash fails.
      rerender({ readOnly: false, rawMarkdown: 'hello from disk' });
      act(() => view.dispatch({ changes: { from: 0, insert: '>' } }));
      expect(view.state.doc.toString()).toBe('>hello from disk');
    });

    it('opens no table cell while read-only', async () => {
      const { container } = mount(true);
      await settle();
      const cell = pressCell(container, 'alpha');
      await settle();
      expect(cell.hasAttribute('data-cell-editing')).toBe(false);
      expect(cell.getAttribute('contenteditable')).toBeNull();
    });

    it('closes an open table cell when it turns read-only, and its typing changes nothing', async () => {
      const { container, view, rerender, onChange } = mount(false);
      await settle();
      const cell = pressCell(container, 'alpha');
      await settle();
      expect(cell.hasAttribute('data-cell-editing')).toBe(true);
      rerender({ readOnly: true });
      await settle();
      expect(cell.hasAttribute('data-cell-editing')).toBe(false);
      expect(cell.getAttribute('contenteditable')).toBeNull();
      // Typing that still reaches the cell (a keystroke already on its way)
      // goes through the grid's input handler, which dispatches the change.
      cell.textContent = 'alphaX';
      act(() => {
        cell.setAttribute('data-cell-editing', '');
        cell.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      });
      expect(view.state.doc.toString()).toBe(tableDoc);
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('a marker glued in front of a list item (#457)', () => {
    const MARKER =
      '<!-- @comment{"id":"a","anchor":"two","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const GLUED = `- one\n${MARKER}- two\n`;
    const FIXED = `- one\n- ${MARKER}two\n`;
    type P = { rawMarkdown: string; readOnly?: boolean; textLoading?: boolean };
    /** Lets the repair's deferred attempt, and any retry, run. */
    const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
    const mount = (p: P) => {
      const onChange = vi.fn();
      const el = (q: P) => (
        <LiveEditor
          rawMarkdown={q.rawMarkdown}
          readOnly={q.readOnly}
          textLoading={q.textLoading}
          onChange={onChange}
          activeCommentId={null}
          onHighlightClick={() => {}}
        />
      );
      const r = render(el(p));
      return {
        onChange,
        text: () => viewOf(r.container).state.doc.toString(),
        rerender: (q: P) => r.rerender(el(q)),
      };
    };
    afterEach(() => {
      parse.slowParses = 0;
    });
    it('moves past the dash as the editor opens, and reports it once', async () => {
      const { text, onChange } = mount({ rawMarkdown: GLUED });
      await settle();
      expect(text()).toBe(FIXED);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith(FIXED);
    });
    it("waits for a loading tab's text", async () => {
      const { text, rerender, onChange } = mount({ rawMarkdown: '', textLoading: true });
      await settle();
      rerender({ rawMarkdown: GLUED });
      await settle();
      expect(text()).toBe(FIXED);
      expect(onChange).toHaveBeenLastCalledWith(FIXED);
    });
    it('leaves text that reaches a loaded empty file later', async () => {
      const { text, rerender, onChange } = mount({ rawMarkdown: '' });
      await settle();
      rerender({ rawMarkdown: GLUED });
      await settle();
      expect(text()).toBe(GLUED);
      expect(onChange).not.toHaveBeenCalled();
    });
    it('waits while the editor is read-only, then moves once it takes typing', async () => {
      const { text, rerender, onChange } = mount({ rawMarkdown: '', textLoading: true });
      // The text arrives in the same render that makes the editor read-only.
      rerender({ rawMarkdown: GLUED, readOnly: true });
      await settle();
      expect(text()).toBe(GLUED);
      expect(onChange).not.toHaveBeenCalled();
      rerender({ rawMarkdown: GLUED, readOnly: false });
      await settle();
      expect(text()).toBe(FIXED);
      expect(onChange).toHaveBeenLastCalledWith(FIXED);
    });
    it('leaves text that changed while the editor was read-only', async () => {
      const { text, rerender, onChange } = mount({ rawMarkdown: 'draft', readOnly: true });
      await settle();
      // An agent's rewrite lands during the hold.
      rerender({ rawMarkdown: GLUED, readOnly: true });
      rerender({ rawMarkdown: GLUED, readOnly: false });
      await settle();
      expect(text()).toBe(GLUED);
      expect(onChange).not.toHaveBeenCalled();
    });
    it('tries again while the parse is still under way', async () => {
      parse.slowParses = 2;
      const { text } = mount({ rawMarkdown: GLUED });
      await settle();
      expect(text()).toBe(GLUED);
      await settle(200);
      expect(parse.slowParses).toBe(0);
      expect(text()).toBe(FIXED);
    });
  });

  it('handoff settles an open line before capturing', () => {
    const onChange = vi.fn();
    const ref = React.createRef<LiveEditorHandle>();
    const doc = 'One.\n\nTwo.\n';
    const { container } = render(
      <LiveEditor ref={ref} rawMarkdown={doc} onChange={onChange} activeCommentId={null} />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 4 } }));
    act(() => {
      runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter' }), 'editor');
    });
    // Enter at the paragraph's end opened an empty line to type into.
    expect(view.state.doc.toString()).not.toBe(doc);
    const scrollEl = document.createElement('div');
    document.body.appendChild(scrollEl);
    const h = ref.current!.handoff(scrollEl)!;
    scrollEl.remove();
    expect(h.doc).toBe(doc);
    expect(onChange).toHaveBeenLastCalledWith(doc);
    expect(h.caret).toBe(4);
    // The unmount cleanup that follows a view switch finds nothing to change.
    onChange.mockClear();
    cleanup();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('places a handed caret when its scroller mounts with it and the ref is not attached yet', () => {
    // A view switch mounts a new scroller with the editor, and React attaches
    // an ancestor's ref after its children's layout effects: the ref is still
    // empty at the editor's mount (outside StrictMode's second mount).
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      const doc = 'One\n\nTwo\n\nThree\n';
      const seen: Array<HTMLElement | null> = [];
      function Probe({ scrollRef }: { scrollRef: React.RefObject<HTMLDivElement | null> }) {
        React.useLayoutEffect(() => {
          seen.push(scrollRef.current);
        }, [scrollRef]);
        return null;
      }
      function Host() {
        const scrollRef = React.useRef<HTMLDivElement>(null);
        return (
          <div ref={scrollRef} data-doc-scroller>
            <Probe scrollRef={scrollRef} />
            <LiveEditor
              rawMarkdown={doc}
              onChange={() => {}}
              activeCommentId={null}
              onHighlightClick={() => {}}
              scrollContainerRef={scrollRef}
              handoff={{
                doc,
                caret: doc.indexOf('Two'),
                caretTop: 40,
                topPos: 0,
                history: null,
                outside: null,
                homes: null,
              }}
            />
          </div>
        );
      }
      const scrolled = vi.spyOn(Element.prototype, 'scrollTop', 'set');
      const { container } = render(<Host />);
      const scroller = container.querySelector<HTMLElement>('[data-doc-scroller]')!;
      expect(seen).toEqual([null]);
      // The restore ran on this scroller.
      expect(scrolled.mock.contexts).toContain(scroller);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a handed-over caret on a span arrives quiet: no syntax shows until the reader moves', () => {
    const doc = 'Say **bold** then more\n';
    const caret = doc.indexOf('bold') + 2;
    const scrollEl = document.createElement('div');
    document.body.appendChild(scrollEl);
    const { container } = render(
      <LiveEditor
        rawMarkdown={doc}
        onChange={() => {}}
        activeCommentId={null}
        scrollContainerRef={{ current: scrollEl }}
        handoff={{ doc, caret, caretTop: 0, topPos: 0, history: null, outside: null, homes: null }}
      />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ effects: setFocus.of(true) }));
    expect(view.state.selection.main.head).toBe(caret);
    expect(view.contentDOM.textContent).not.toContain('**');
    act(() => {
      cursorCharRight(view);
    });
    expect(view.contentDOM.textContent).toContain('**bold**');
    scrollEl.remove();
  });
});
