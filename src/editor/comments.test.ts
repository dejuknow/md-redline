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
  it('allows typing right before the marker', () => {
    const out = apply(state(), m.from, m.from, 'X');
    expect(out).toContain('X' + MARKER);
  });
  it('lets an externalSync transaction touch a marker', () => {
    const out = apply(state(), m.from, m.to, '', true);
    expect(out).not.toContain('@comment');
  });
  it('refuses a partial overlap that starts before the marker and ends inside it', () => {
    expect(apply(state(), m.from - 10, m.from + 15)).toBe(DOC);
  });
  it('allows a deletion that extends past the marker on both sides', () => {
    const out = apply(state(), m.from - 1, m.to + 1);
    expect(out).not.toContain('@comment');
  });
});

describe('marker change filter with multiple markers', () => {
  const MARKER2 =
    '<!-- @comment{"id":"c2","anchor":"Next","text":"t2","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
  const doc = `${DOC}\n${MARKER2}`;
  const [m1, m2] = markerRanges(doc);

  function applyChange(from: number, to: number, insert = '') {
    return state(doc).update({ changes: { from, to, insert } }).state.doc.toString();
  }

  it('refuses a partial overlap on the second marker, leaving the first alone', () => {
    expect(applyChange(m2.from - 10, m2.from + 15)).toBe(doc);
  });
  it('allows a full-coverage deletion of the second marker, leaving the first alone', () => {
    // The second marker ends the document, so the deletion reaches past it
    // on the left only.
    const out = applyChange(m2.from - 1, m2.to);
    expect(out).toContain(MARKER);
    expect(out).not.toContain('"id":"c2"');
  });
  it('allows an edit in the gap between two markers', () => {
    const out = applyChange(m1.to, m1.to, 'X');
    expect(out).toContain(MARKER + 'X');
    expect(out).toContain(MARKER2);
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

describe('anchorSync', () => {
  const anchorOf = (s: EditorState) => {
    const r = commentAnchorRanges(s.doc.toString()).get('c1');
    return r ? s.sliceDoc(r.from, r.to) : null;
  };
  it('rewrites the marker so the comment follows text typed inside its anchor', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({ changes: { from: a.from + 4, insert: 'ZZ' } }).state;
    expect(next.doc.toString()).toContain('"anchor":"usedZZ once"');
    expect(anchorOf(next)).toBe('usedZZ once');
  });
  it('rewrites the contexts when the marker carries them', () => {
    const marker = MARKER.replace(
      '"text"',
      '"contextBefore":"only be ","contextAfter":"\\n\\n## Next","text"',
    );
    const s = state(DOC.replace(MARKER, marker));
    const a = commentAnchorRanges(s.doc.toString()).get('c1')!;
    const next = s
      .update({ changes: { from: a.to, to: a.to, insert: '' }, selection: { anchor: a.from } })
      .state.update({ changes: { from: a.from, to: a.from + 4, insert: 'read' } }).state;
    expect(next.doc.toString()).toContain(
      '"contextBefore":"cking the link\\n\\n- Each link can only be ","contextAfter":"\\n\\n## Next"',
    );
    expect(anchorOf(next)).toBe('read once');
  });
  it('leaves an insertion at the anchor edge outside it', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({ changes: { from: a.to, insert: ' more' } }).state;
    expect(next.doc.toString()).toContain('"anchor":"used once"');
    expect(anchorOf(next)).toBe('used once');
  });
  it('does not touch the marker for an external sync', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({
      changes: { from: a.from + 4, insert: 'ZZ' },
      annotations: externalSync.of(true),
    }).state;
    expect(next.doc.toString()).toContain('"anchor":"used once"');
  });
});
