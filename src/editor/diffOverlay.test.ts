import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { computeDiff } from '../lib/diff';
import { blockWidgets } from './blockWidgets';
import { diffChunkPositions, diffConfig, diffOverlay, diffRows } from './diffOverlay';

function setup(oldText: string, newText: string) {
  const lines = computeDiff(oldText, newText);
  // No comment markers here, so clean and raw lines coincide.
  const newCleanToRawLine = newText.split('\n').map((_, i) => i);
  const cfg = { lines, newCleanToRawLine };
  const state = EditorState.create({
    doc: newText,
    extensions: [diffConfig.of(cfg), diffOverlay()],
  });
  return { state, cfg };
}

// Same as setup(), but with blockWidgets() installed too, so a table in
// newText collapses into a single block widget the way it does in the app.
function setupWithBlocks(oldText: string, newText: string) {
  const lines = computeDiff(oldText, newText);
  const newCleanToRawLine = newText.split('\n').map((_, i) => i);
  const cfg = { lines, newCleanToRawLine };
  const state = EditorState.create({
    doc: newText,
    extensions: [
      markdown({ base: markdownLanguage }),
      blockWidgets(),
      diffConfig.of(cfg),
      diffOverlay(),
    ],
  });
  return { state, cfg };
}

const kindOf = (
  state: EditorState,
  pos: number,
  deco: { spec: { class?: string; widget?: unknown } },
) =>
  deco.spec.widget
    ? `removed@${state.doc.lineAt(pos).number}`
    : `${deco.spec.class}@${state.doc.lineAt(pos).number}`;

describe('diffRows', () => {
  it('marks a replaced line as modified and a new line as added, in one chunk each', () => {
    const { state, cfg } = setup('a\nb\nc\n', 'a\nB\nc\nd\n');
    const rows = diffRows(state, cfg);
    expect(rows.map((r) => [kindOf(state, r.pos, r.deco as never), r.chunk])).toEqual([
      ['cm-diff-modified@2', 0],
      ['cm-diff-added@4', 1],
    ]);
    expect(rows[0].deco.spec.attributes.title).toBe('Was: b');
  });

  it('draws removed lines with nothing in their place as a widget before the next line', () => {
    const { state, cfg } = setup('a\nb\nc\nd\n', 'a\nd\n');
    const rows = diffRows(state, cfg);
    expect(rows.map((r) => kindOf(state, r.pos, r.deco as never))).toEqual(['removed@2']);
    expect(rows[0].deco.spec.side).toBe(-1);
  });

  it('pairs a run line by line and leaves the surplus as a widget after the pairs', () => {
    const { state, cfg } = setup('a\nb\nc\nd\ne\n', 'a\nB\ne\n');
    const rows = diffRows(state, cfg);
    expect(rows.map((r) => [kindOf(state, r.pos, r.deco as never), r.chunk])).toEqual([
      ['cm-diff-modified@2', 0],
      ['removed@3', 0],
    ]);
  });

  it('numbers chunks as useDiffLines counts them and reports each chunk once', () => {
    const { state } = setup('a\nb\nc\nd\ne\nf\n', 'A\nb\nc\nD\nE\nf\ng\n');
    const positions = diffChunkPositions(state);
    expect(positions.map((p) => state.doc.lineAt(p).number)).toEqual([1, 4, 7]);
  });

  it('draws a removed table row after the collapsed table, not inside it', () => {
    const head = '| a | b |\n|---|---|\n| 1 | 2 |\n';
    const { state, cfg } = setupWithBlocks(
      `x\n${head}| 3 | 4 |\n| 5 | 6 |\n`,
      `x\n${head}| 5 | 6 |\n`,
    );
    const rows = diffRows(state, cfg);
    expect(rows).toHaveLength(1);
    // The line after the removed row is still inside the table, which the
    // block widget replaces whole, so the widget sits at the table's end.
    const tableEnd = state.doc.line(5).to;
    expect(rows[0].pos).toBe(tableEnd);
    expect(rows[0].deco.spec.side).toBe(1);
  });

  it('draws nothing without a change set', () => {
    const state = EditorState.create({
      doc: 'a\n',
      extensions: [diffConfig.of(null), diffOverlay()],
    });
    expect(diffChunkPositions(state)).toEqual([]);
  });
});
