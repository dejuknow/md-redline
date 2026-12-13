// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { deleteCharBackward, insertNewlineAndIndent } from '@codemirror/commands';
import { activeCommentFacet, commentGuards, markerRanges } from './comments';
import {
  expandedMarkersFacet,
  markerToggle,
  rawLineNumbers,
  rawSourceDecorations,
} from './rawMarkers';
import { externalSync } from './sync';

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

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) {
    v.destroy();
    v.dom.parentElement?.remove();
  }
});

function marker(fields: Record<string, string>): string {
  return `<!-- @comment${JSON.stringify(fields)} -->`;
}

const C1 = marker({
  id: 'c1',
  anchor: 'Text',
  text: 'Look here',
  author: 'Ann',
  timestamp: '2026-01-01T00:00:00.000Z',
});

interface Setup {
  view: EditorView;
  toggle: ReturnType<typeof vi.fn>;
  expanded: Compartment;
  active: Compartment;
}

function setup(doc: string, activeId: string | null = null, extra: Extension = []): Setup {
  const toggle = vi.fn();
  const expanded = new Compartment();
  const active = new Compartment();
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        commentGuards(),
        rawSourceDecorations(),
        rawLineNumbers(),
        expanded.of(expandedMarkersFacet.of(new Set())),
        active.of(activeCommentFacet.of(activeId)),
        markerToggle.of(toggle),
        extra,
      ],
    }),
  });
  views.push(view);
  return { view, toggle, expanded, active };
}

/** Every atomic range the view reports, as plain spans. */
function atomicSpans(view: EditorView): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  for (const f of view.state.facet(EditorView.atomicRanges)) {
    f(view).between(0, view.state.doc.length, (from, to) => {
      out.push({ from, to });
    });
  }
  return out;
}

describe('rawSourceDecorations', () => {
  it('pill replaces the marker and is atomic', () => {
    const doc = `Text${C1}.`;
    const { view } = setup(doc);
    const markers = view.contentDOM.querySelectorAll('.raw-comment-marker');
    expect(markers).toHaveLength(1);
    const el = markers[0] as HTMLElement;
    expect(el.classList.contains('raw-marker-folded')).toBe(true);
    expect(el.dataset.commentId).toBe('c1');
    expect(el.querySelector('.raw-marker-pill')?.textContent).toBe('Ann: Look here');
    expect(el.querySelector('.raw-marker-json')?.textContent).toBe(C1);
    expect(atomicSpans(view)).toEqual([{ from: 4, to: 4 + C1.length }]);
  });

  it('fold follows the facet and mousedown calls the toggle', () => {
    const doc = `Text${C1}.`;
    const { view, toggle, expanded } = setup(doc);
    view.dispatch({ selection: { anchor: 1 } });
    const pill = view.contentDOM.querySelector('.raw-marker-pill') as HTMLElement;
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    pill.dispatchEvent(ev);
    expect(toggle).toHaveBeenCalledWith('c1');
    expect(ev.defaultPrevented).toBe(true);
    expect(view.state.selection.main.head).toBe(1);

    view.dispatch({ effects: expanded.reconfigure(expandedMarkersFacet.of(new Set(['c1']))) });
    const el = view.contentDOM.querySelector('.raw-comment-marker') as HTMLElement;
    expect(el.classList.contains('raw-marker-folded')).toBe(false);
    expect(el.querySelector('.raw-marker-json')?.textContent).toBe(C1);
  });

  it('multiline marker', () => {
    // JSON allows a line break between tokens; the parser reads the marker
    // as one span across two lines.
    const split = C1.replace('"author"', '\n"author"');
    const doc = `A\n${split}\nB`;
    const spans = markerRanges(doc);
    expect(spans).toHaveLength(1);
    const { view, expanded } = setup(doc);
    expect(view.state.doc.lineAt(spans[0].from).number).toBe(2);
    expect(view.state.doc.lineAt(spans[0].to).number).toBe(3);

    const lines = view.contentDOM.querySelectorAll('.cm-line');
    expect(lines).toHaveLength(view.state.doc.lines);
    expect(lines[1].querySelector('.raw-marker-pill')?.textContent).toBe('Ann: Look here');
    // The second row is RawView's reopened span: the marker with the line's
    // slice of the JSON, hidden while folded, and no second pill.
    const second = lines[2].querySelector('.raw-comment-marker') as HTMLElement;
    expect(second.classList.contains('raw-marker-folded')).toBe(true);
    expect(second.dataset.commentId).toBe('c1');
    expect(second.querySelector('.raw-marker-pill')).toBeNull();
    expect(lines[2].textContent).toBe(split.slice(split.indexOf('\n') + 1));
    expect(atomicSpans(view)).toEqual([{ from: spans[0].from, to: spans[0].to }]);

    view.dispatch({ effects: expanded.reconfigure(expandedMarkersFacet.of(new Set(['c1']))) });
    const unfolded = view.contentDOM.querySelectorAll('.cm-line')[2];
    expect(unfolded.querySelector('.raw-marker-folded')).toBeNull();
    expect(unfolded.querySelector('.raw-marker-json')?.textContent).toBe(
      split.slice(split.indexOf('\n') + 1),
    );
  });

  it('a marker with an empty line inside its JSON draws every line and stays atomic', () => {
    // JSON allows a blank line between tokens; that line is an empty piece
    // of the marker, which has nothing to draw.
    const split = C1.replace('"author"', '\n\n"author"');
    const doc = `A\n${split}\nB`;
    const spans = markerRanges(doc);
    expect(spans).toHaveLength(1);
    const { view } = setup(doc);
    const lines = view.contentDOM.querySelectorAll('.cm-line');
    expect(lines).toHaveLength(view.state.doc.lines);
    expect(lines[1].querySelector('.raw-marker-pill')?.textContent).toBe('Ann: Look here');
    expect(lines[2].textContent).toBe('');
    expect(lines[3].querySelector('.raw-comment-marker')?.getAttribute('data-comment-id')).toBe(
      'c1',
    );
    expect(atomicSpans(view)).toEqual([{ from: spans[0].from, to: spans[0].to }]);
  });

  it('an external change that puts an empty line inside a marker draws it', () => {
    const doc = `A\n${C1}\nB`;
    const { view } = setup(doc);
    const at = doc.indexOf('"author"');
    // A host sync (an agent's write) reformats the marker's JSON.
    view.dispatch({ changes: { from: at, insert: '\n\n' }, annotations: externalSync.of(true) });
    expect(view.state.doc.toString()).toContain('\n\n"author"');
    const spans = markerRanges(view.state.doc.toString());
    expect(spans).toHaveLength(1);
    expect(view.contentDOM.querySelectorAll('.cm-line')).toHaveLength(view.state.doc.lines);
    expect(atomicSpans(view)).toEqual([{ from: spans[0].from, to: spans[0].to }]);
  });

  it('gutter numbers are raw-line-number spans', () => {
    const { view } = setup('one\ntwo\nthree');
    // The spacer (CodeMirror's hidden width probe) holds one too; skip it.
    const numbers = [
      ...view.dom.querySelectorAll<HTMLElement>('.raw-source-gutter .cm-gutterElement'),
    ]
      .filter((el) => el.style.visibility !== 'hidden')
      .map((el) => el.querySelector('span.raw-line-number')?.textContent);
    expect(numbers).toEqual(['1', '2', '3']);
  });

  it('active marker gets the ring class', () => {
    const { view, active } = setup(`Text${C1}.`, 'c1');
    expect(view.contentDOM.querySelector('.raw-comment-marker-active')).not.toBeNull();
    view.dispatch({ effects: active.reconfigure(activeCommentFacet.of(null)) });
    expect(view.contentDOM.querySelector('.raw-comment-marker-active')).toBeNull();
  });

  it('colouring uses raw classes', () => {
    const { view } = setup('# Title\n\nSome **b** text');
    expect(view.contentDOM.querySelector('.raw-heading')?.textContent).toBe('# Title');
    expect(view.contentDOM.querySelector('.raw-bold')?.textContent).toBe('**b**');
  });

  it('malformed marker', () => {
    const bad = '<!-- @comment{not json} -->';
    const doc = `Text ${bad} end`;
    // The parser reads it as a marker (it is no unclosed example), so it is
    // drawn and protected as one, without a pill.
    expect(markerRanges(doc)).toEqual([{ from: 5, to: 5 + bad.length }]);
    const { view } = setup(doc);
    const el = view.contentDOM.querySelector('.raw-comment-marker') as HTMLElement;
    expect(el.textContent).toBe(bad);
    expect(el.querySelector('.raw-marker-pill')).toBeNull();
    expect(el.hasAttribute('data-comment-id')).toBe(false);
    expect(view.contentDOM.querySelector('.raw-html-comment')).toBeNull();

    view.dispatch({ selection: { anchor: 5 + bad.length } });
    deleteCharBackward(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("edits at a pill's edges", () => {
    // The anchor sits away from the marker, so anchorSync (which follows
    // edits to the anchored words) stays out of what this test measures.
    const m = marker({
      id: 'c2',
      anchor: 'Some',
      text: 'Note',
      author: 'Ann',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    const doc = `Some words ${m} end`;
    const from = 11;
    const to = from + m.length;
    const { view } = setup(doc);
    view.dispatch({ selection: { anchor: from } });
    view.dispatch(view.state.replaceSelection('X'));
    expect(view.state.doc.toString()).toBe(`Some words X${m} end`);
    view.dispatch({ selection: { anchor: to + 1 } });
    view.dispatch(view.state.replaceSelection('Y'));
    expect(view.state.doc.toString()).toBe(`Some words X${m}Y end`);

    const lineDoc = `Para\n${C1}\nNext`;
    const s = setup(lineDoc);
    s.view.dispatch({ selection: { anchor: 5 + C1.length } });
    insertNewlineAndIndent(s.view);
    expect(s.view.state.doc.toString()).toBe(`Para\n${C1}\n\nNext`);
    expect(s.view.state.doc.line(2).text).toBe(C1);
  });
});
