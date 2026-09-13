// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import {
  markerRanges,
  commentMarkerChips,
  markerChipField,
  commentAnchorField,
} from './markerChips';
import { serializeComment } from '../lib/comment-parser';

function marker(anchor: string): string {
  return serializeComment({
    id: 'x',
    anchor,
    text: 't',
    author: 'User',
    timestamp: '2024-01-01T00:00:00.000Z',
  });
}

describe('markerRanges', () => {
  it('finds a marker span in the buffer', () => {
    const m = marker('world');
    const text = `hello ${m}world`;
    const ranges = markerRanges(text);
    expect(ranges).toHaveLength(1);
    expect(text.slice(ranges[0].from, ranges[0].to)).toBe(m);
  });

  it('returns empty when there are no markers', () => {
    expect(markerRanges('plain text')).toEqual([]);
  });

  it('finds multiple markers in document order', () => {
    const m1 = marker('a');
    const m2 = marker('b');
    const text = `${m1}a ${m2}b`;
    const ranges = markerRanges(text);
    expect(ranges).toHaveLength(2);
    expect(ranges[0].from).toBeLessThan(ranges[1].from);
  });
});

describe('commentMarkerChips', () => {
  it('decorates each marker without altering the buffer text', () => {
    const m = marker('world');
    const text = `hello ${m}world`;
    const state = EditorState.create({ doc: text, extensions: [commentMarkerChips()] });
    // The buffer keeps the marker bytes verbatim — only the rendering is replaced.
    expect(state.doc.toString()).toBe(text);
    expect(state.field(markerChipField).size).toBe(1);
  });

  it('recomputes decorations after an edit', () => {
    const m = marker('world');
    const text = `hello ${m}world`;
    const state = EditorState.create({ doc: text, extensions: [commentMarkerChips()] });
    const next = state.update({ changes: { from: 0, insert: 'XYZ ' } }).state;
    expect(next.field(markerChipField).size).toBe(1);
    expect(next.doc.toString()).toBe(`XYZ ${text}`);
  });

  it('marks the anchored text following each marker', () => {
    const m = marker('world');
    const text = `hello ${m}world`;
    const state = EditorState.create({ doc: text, extensions: [commentMarkerChips()] });
    const anchors = state.field(commentAnchorField);
    // one mark, spanning "world" (the 5 chars after the hidden marker).
    let count = 0;
    let span: { from: number; to: number } | null = null;
    anchors.between(0, text.length, (from, to) => {
      count++;
      span = { from, to };
    });
    expect(count).toBe(1);
    expect(text.slice(span!.from, span!.to)).toBe('world');
  });
});
