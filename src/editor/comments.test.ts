// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { commentLayer, markerRanges, commentAnchorRanges, anchorRange } from './comments';
import { externalSync } from './sync';

const MARKER =
  '<!-- @comment{"id":"c1","anchor":"used once","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
const DOC = `- Clicking the link\n${MARKER}\n- Each link can only be used once\n\n## Next`;

function state(doc = DOC) {
  return EditorState.create({ doc, extensions: [commentLayer()] });
}

describe('markerRanges', () => {
  it('finds every marker span', () => {
    const r = markerRanges(DOC);
    expect(r).toHaveLength(1);
    expect(DOC.slice(r[0].from, r[0].to)).toBe(MARKER);
  });
});

describe('commentAnchorRanges', () => {
  it('locates the anchor text nearest the marker, not the marker position', () => {
    const r = commentAnchorRanges(DOC).get('c1')!;
    expect(DOC.slice(r.from, r.to)).toBe('used once');
  });
  it('prefers the occurrence after the marker on a tie', () => {
    const doc = `used once\n${MARKER}\nused once`;
    const r = commentAnchorRanges(doc).get('c1')!;
    expect(r.from).toBeGreaterThan(doc.indexOf(MARKER));
  });
  it('anchorRange returns null for an unknown id', () => {
    expect(anchorRange(DOC, 'nope')).toBeNull();
  });
});

describe('marker change filter', () => {
  const m = markerRanges(DOC)[0];

  function apply(s: EditorState, from: number, to: number, insert = '', external = false) {
    const tr = s.update({
      changes: { from, to, insert },
      ...(external ? { annotations: externalSync.of(true) } : {}),
    });
    return tr.state.doc.toString();
  }

  it('refuses a Backspace at the marker end', () => {
    expect(apply(state(), m.to - 1, m.to)).toBe(DOC);
  });
  it('refuses a Delete at the marker start', () => {
    expect(apply(state(), m.from, m.from + 1)).toBe(DOC);
  });
  it('refuses typing inside a marker', () => {
    expect(apply(state(), m.from + 5, m.from + 5, 'x')).toBe(DOC);
  });
  it('refuses deleting exactly the marker', () => {
    expect(apply(state(), m.from, m.to)).toBe(DOC);
  });
  it('allows a deletion that extends past the marker', () => {
    const out = apply(state(), m.from - 1, m.to);
    expect(out).not.toContain('@comment');
  });
  it('allows typing right after the marker', () => {
    const out = apply(state(), m.to, m.to, 'X');
    expect(out).toContain(MARKER + 'X');
  });
  it('lets an externalSync transaction touch a marker', () => {
    const out = apply(state(), m.from, m.to, '', true);
    expect(out).not.toContain('@comment');
  });
});

describe('decorations', () => {
  it('hides the marker and paints the anchor with data-comment-ids', () => {
    const view = new EditorView({ parent: document.body, state: state() });
    try {
      expect(view.contentDOM.querySelector('mark[data-comment-ids="c1"]')?.textContent).toBe(
        'used once',
      );
      expect(view.contentDOM.textContent).not.toContain('@comment');
    } finally {
      view.destroy();
    }
  });
});
